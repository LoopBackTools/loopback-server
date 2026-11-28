import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Peer, ServerFrame } from "../../src/core/domain/room-frames.ts";
import { ADMIT_HEADER } from "../../src/core/space/room.ts";
import type { AdmitPeer } from "../../src/core/space/room.ts";

/**
 * A room relays its peers' pointers and selections and keeps who is in it from its sockets alone.
 * Each socket here is opened as the room's parent will open one: a request with the admit header
 * and an upgrade, through the room's stub.
 */

const stubOf = (name: string) => env.ROOMS.get(env.ROOMS.idFromName(name));

let counter = 0;
const freshRoom = () => stubOf(`room-${(counter += 1)}-${crypto.randomUUID()}`);

const admit = (id: string, canEdit = true): AdmitPeer => ({
	id,
	name: id.toUpperCase(),
	kind: "person",
	canEdit,
	epoch: 1,
});

const AT = { block: 0, version: 1, rev: 0 } as const;

/** A socket's frames, and a wait for each. */
const listen = (socket: WebSocket) => {
	const frames: Array<ServerFrame> = [];
	const waiting = new Set<() => void>();

	socket.addEventListener("message", (event) => {
		if (event.data === "pong") {
			return;
		}

		frames.push(JSON.parse(String(event.data)));

		for (const wake of waiting) {
			wake();
		}
	});
	socket.accept();

	const heard = (matches: (frame: ServerFrame) => boolean) =>
		new Promise<ServerFrame>((resolve, reject) => {
			const check = () => {
				const found = frames.find(matches);

				if (found !== undefined) {
					waiting.delete(check);
					clearTimeout(timer);
					resolve(found);
				}
			};

			const timer = setTimeout(() => {
				waiting.delete(check);
				reject(new Error(`No such frame came: ${JSON.stringify(frames)}`));
			}, 2000);

			waiting.add(check);
			check();
		});

	/** Waits until all the room had sent this socket has come: it answers a ping after what it sent. */
	const caughtUp = () =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("No pong came.")), 5000);

			const onMessage = (event: MessageEvent) => {
				if (event.data === "pong") {
					clearTimeout(timer);
					socket.removeEventListener("message", onMessage);
					resolve();
				}
			};

			socket.addEventListener("message", onMessage);
			socket.send("ping");
		});

	return { frames, heard, caughtUp, socket };
};

const open = async (room: ReturnType<typeof freshRoom>, who: AdmitPeer) => {
	const response = await room.fetch("https://room/", {
		headers: { Upgrade: "websocket", [ADMIT_HEADER]: JSON.stringify(who) },
	});

	const { webSocket } = response;

	if (webSocket === null) {
		throw new Error(`Not upgraded: ${response.status}`);
	}

	const opened = listen(webSocket);
	const admitted = await opened.heard((frame) => frame.t === "admitted");

	if (admitted.t !== "admitted") {
		throw new Error("unreachable");
	}

	return { ...opened, admitted };
};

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

		await a.caughtUp();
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

		await a.caughtUp();
		expect(a.frames.some((frame) => frame.t === "select")).toBe(false);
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

		await b.caughtUp();
		expect(b.frames.some((frame) => frame.t === "pointer")).toBe(false);
	});
});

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
		]);
	});
});
