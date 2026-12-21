import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { RECONNECT_ONTO_NEW_CODE, SOCKET_ENDED_CODE } from "@loopbacktools/contract";
import type { Peer, ServerFrame } from "@loopbacktools/contract/room";
import type { Room } from "../../src/core/space/room.ts";
import { RING_SIZE } from "../../src/core/domain/room.ts";
import { EVENTS } from "../../src/log/events.ts";
import { buildOf } from "../../src/restart.ts";
import { holdRoomSocket, releaseRoomSocket } from "./room-clock.ts";
import { admit, AT, freshRoom, open, SENTINEL, settled } from "./room-helpers.ts";

/**
 * A room's life: the agents waiting in it, access that changes, a build that moves on, a wake from
 * hibernation, a round frozen, and the room's end.
 */

const SEED = "a --> b";

const at = (rev: number, version = 1, block = 0) => ({ version, block, rev });

const seeded = async () => {
	const room = freshRoom();

	await room.open([{ version: 1, block: 0, source: SEED }]);

	return room;
};

/** Whose socket it is, as the room attached it. */
const heldBy = (socket: WebSocket): string | undefined => {
	const attached: { readonly id?: string } | null = socket.deserializeAttachment();

	return attached?.id;
};

const peersOf = (frame: ServerFrame): ReadonlyArray<Peer> =>
	frame.t === "peers" || frame.t === "admitted" ? frame.peers : [];

const edit = (rev: number, version = 1) =>
	JSON.stringify({
		v: 1,
		t: "edit",
		at: at(rev, version),
		changes: [{ from: 0, to: 0, insert: "x" }],
		says: "why",
	});

/** When a socket closes, and with what code. */
const closing = (socket: WebSocket) =>
	new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});

const noSentinel = (frame: ServerFrame) => !(frame.t === "refused" && frame.at?.block === SENTINEL);

describe("a room's agents", () => {
	it("tells everyone an agent is waiting, and again when it is not", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));

		await room.agent({ id: "a1", name: "Claude Code" }, true);

		const told = await a.heard((frame) => peersOf(frame).some((peer) => peer.id === "a1"));
		expect(peersOf(told).find((peer) => peer.id === "a1")).toEqual({
			id: "a1",
			name: "Claude Code",
			kind: "agent",
			canEdit: false,
			clients: [],
			tone: 1,
		});

		await room.agent({ id: "a1", name: "Claude Code" }, false);
		const after = a.heardAfter(told);

		await a.heard(
			(frame) =>
				frame.t === "peers" && frame.peers.every((peer) => peer.id !== "a1") && after(frame),
		);
	});

	it("tells no one when told of an agent as it already stands", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		await room.agent({ id: "a1", name: "Claude Code" }, true);
		await a.heard((frame) => peersOf(frame).some((peer) => peer.id === "a1"));
		await settled(a);
		a.frames.length = 0;

		await room.agent({ id: "a1", name: "Claude Code" }, true);
		await room.agent({ id: "a2", name: "Codex" }, false);
		await settled(a);

		expect(a.frames.filter(noSentinel)).toEqual([]);
	});

	it("gives a person who comes after an agent a tone the agent does not hold", async () => {
		const room = freshRoom();
		await room.agent({ id: "a1", name: "Claude Code" }, true);
		const a = await open(room, admit("ann"));

		const tones = a.admitted.peers.map((peer) => peer.tone);
		expect(new Set(tones).size).toBe(2);
	});

	it("takes an edit from no agent: the agent holds no socket", async () => {
		const room = await seeded();
		await room.agent({ id: "a1", name: "Claude Code" }, true);
		const a = await open(room, admit("ann"));

		a.socket.send(JSON.stringify({ v: 1, t: "edit", at: at(0), changes: [], says: "x", by: "a1" }));
		await settled(a);

		const [stored] = await runInDurableObject(room, (_i, state) =>
			state.storage.sql.exec("SELECT by FROM updates").toArray(),
		);

		expect(stored?.by).toBe("ann");
	});
});

/** The events of the warnings the room writes while `run` runs. */
const warnedWhile = async (run: () => Promise<void>) => {
	const warned = vi.spyOn(console, "warn");

	try {
		await run();

		return warned.mock.calls.map(([line]) => {
			const written: { readonly event?: unknown } | undefined = line;

			return written?.event;
		});
	} finally {
		warned.mockRestore();
	}
};

describe("a room as access changes", () => {
	it("closes a person's tabs with 4001, keeps the others, and tells them", async () => {
		const room = freshRoom();
		const p1a = await open(room, admit("p1"));
		const p1b = await open(room, admit("p1"));
		const p2 = await open(room, admit("p2"));
		const closed = [closing(p1a.socket), closing(p1b.socket)];
		let p2Closed = false;
		void closing(p2.socket).then(() => {
			p2Closed = true;
		});

		await room.drop("p1");

		expect(await Promise.all(closed)).toEqual([4001, 4001]);

		const told = await p2.heard(
			(frame) => frame.t === "peers" && frame.peers.every((peer) => peer.id !== "p1"),
		);

		expect(peersOf(told).map((peer) => peer.id)).toEqual(["p2"]);
		await settled(p2);
		expect(p2Closed).toBe(false);
	});

	it("drops a person whose id is longer than the platform's tag cap, found by their sockets' attachments", async () => {
		const room = freshRoom();
		const long = "p".repeat(300);
		const tall = await open(room, admit(long));
		const other = await open(room, admit("p2"));
		const closed = closing(tall.socket);

		await room.drop(long);

		expect(await closed).toBe(4001);
		await settled(other);
		const { socket } = other;
		expect(socket.readyState).toBe(WebSocket.OPEN);
	});

	it("leaves the person it drops out of the first peers frame after, though their client hasn't answered the close, and warns of nothing", async () => {
		const room = freshRoom();
		await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		expect(b.admitted.peers).toHaveLength(2);
		await settled(b);
		const before = b.frames.length;
		const last = b.frames.at(-1);

		if (last === undefined) {
			throw new Error("Bob heard nothing.");
		}

		const after = b.heardAfter(last);

		const warned = await warnedWhile(async () => {
			// In the room, so the drop's own peers frame goes out before ann's client can answer the
			// close.
			await runInDurableObject(room, (instance) => {
				instance.drop("ann");
			});
			await b.heard((frame) => frame.t === "peers" && after(frame));
		});

		const first = b.frames.slice(before).find((frame) => frame.t === "peers");
		expect(first === undefined ? [] : peersOf(first).map((peer) => peer.id)).toEqual(["bob"]);
		expect(warned).not.toContain(EVENTS.roomSendFailed);
	});

	it("warns of nothing as the sockets it closed close, nor as a socket its client closed does", async () => {
		const room = freshRoom();
		const dropped = await open(room, admit("p1"));
		const leaving = await open(room, admit("p2"));
		const staying = await open(room, admit("p3"));

		const warned = await warnedWhile(async () => {
			const closed = closing(dropped.socket);
			await room.drop("p1");
			expect(await closed).toBe(4001);
			await staying.heard(
				(frame) => frame.t === "peers" && frame.peers.every((peer) => peer.id !== "p1"),
			);
			leaving.socket.close(1000, "bye");
			await staying.heard((frame) => frame.t === "peers" && frame.peers.length === 1);
			await settled(staying);
		});

		expect(warned).toEqual([]);
	});
});

/** An earlier build than the room's, a minute before it. */
const earlierBuild = () => new Date(Date.parse(buildOf(env) ?? "") - 60_000).toISOString();

/** Has a socket the room holds end a moment ago. */
const endNow = (socket: WebSocket) => {
	// SAFETY: a test rewrites the attachment the room wrote, keeping its shape.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as written by the room
	const held = socket.deserializeAttachment() as object;
	socket.serializeAttachment({ ...held, until: Date.now() - 1 });
};

/** Each close the room starts on ann's socket, run in the room, with the code she hears. */
const CLOSES: ReadonlyArray<
	readonly [string, number, boolean, (room: Room, ann: WebSocket) => void]
> = [
	["drops her", 4001, true, (room) => room.drop("ann")],
	["drops all but bob", 4001, true, (room) => room.dropAllBut("bob")],
	["finishes", 1000, false, (room) => void room.finish()],
	[
		"closes her for a flood",
		1008,
		true,
		(room, ann) => {
			for (let x = 0; x <= 40; x += 1) {
				room.webSocketMessage(ann, JSON.stringify({ v: 1, t: "pointer", at: AT, x, y: 0 }));
			}
		},
	],
	[
		"closes her as from an earlier build",
		RECONNECT_ONTO_NEW_CODE,
		true,
		(room, ann) => {
			// SAFETY: a test rewrites the attachment the room wrote, keeping its shape.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as written by the room
			const held = ann.deserializeAttachment() as object;
			ann.serializeAttachment({ ...held, build: earlierBuild() });
			room.webSocketMessage(ann, JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 1 }));
		},
	],
	[
		"closes her at her end, as she sends a frame",
		SOCKET_ENDED_CODE,
		true,
		(room, ann) => {
			endNow(ann);
			room.webSocketMessage(ann, JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 1 }));
		},
	],
	[
		"closes her at her end, as a round starts",
		SOCKET_ENDED_CODE,
		true,
		(room, ann) => {
			endNow(ann);
			room.reset(1, [{ block: 0, source: SEED }]);
		},
	],
	[
		"closes her at her end, by the store's alarm",
		SOCKET_ENDED_CODE,
		true,
		(room, ann) => {
			endNow(ann);

			return room.closeEnded();
		},
	],
];

/** The room's own socket of the person `id`, as the room holds it. */
const socketOf = (state: DurableObjectState, id: string): WebSocket => {
	const found = state.getWebSockets().find((socket) => heldBy(socket) === id);

	if (found === undefined) {
		throw new Error(`No socket of ${id}'s.`);
	}

	return found;
};

/**
 * What a socket is told of who is in the room while `turn` runs, in one turn of the room's, so before
 * any client can answer a close: the ids of each list, up to the answer to a hello of its own that
 * ends the turn.
 */
const toldInTurn = async (
	room: ReturnType<typeof freshRoom>,
	bob: Awaited<ReturnType<typeof open>>,
	turn: (instance: Room, state: DurableObjectState) => void,
) => {
	await settled(bob);
	bob.frames.length = 0;

	await runInDurableObject(room, (instance, state) => {
		turn(instance, state);
		instance.webSocketMessage(
			socketOf(state, bob.admitted.you),
			JSON.stringify({ v: 1, t: "hello", docs: [{ at: at(0, 1, SENTINEL) }] }),
		);
	});

	const last = await bob.heard((frame) => !noSentinel(frame));

	return bob.frames
		.slice(0, bob.frames.indexOf(last))
		.filter((frame) => frame.t === "peers")
		.map((frame) => peersOf(frame).map((peer) => peer.id));
};

describe("a room once it has closed a socket", () => {
	it.each(CLOSES.filter(([, , bobStays]) => bobStays))(
		"tells bob once, and at once, that ann has gone as it %s",
		async (_name, _code, _bobStays, closes) => {
			const room = await seeded();
			await open(room, admit("ann"));
			const b = await open(room, admit("bob"));

			const told = await toldInTurn(room, b, (instance, state) => {
				closes(instance, socketOf(state, "ann"));
			});

			expect(told).toEqual([["bob"]]);
		},
	);

	it("tells bob that ann has gone as a frame of his finds her socket at its end, before the alarm that closes those does", async () => {
		const room = await seeded();
		const ends = Date.now() + 60 * 60_000;
		const a = await open(room, { ...admit("ann"), until: ends });
		const b = await open(room, { ...admit("bob"), until: ends + 60_000 });
		const closed = closing(a.socket);
		holdRoomSocket(a.admitted.client, ends);

		try {
			const told = await toldInTurn(room, b, (instance, state) => {
				instance.webSocketMessage(
					socketOf(state, "bob"),
					JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 1 }),
				);
			});

			expect(told).toEqual([["bob"]]);
			expect(await closed).toBe(SOCKET_ENDED_CODE);
			expect(a.frames.filter((frame) => frame.t === "pointer")).toEqual([]);
		} finally {
			releaseRoomSocket(a.admitted.client);
		}
	});

	// A frame that reaches the room after it closed the socket, as from a client that never answers
	// the close: the test hands it to the room's own handler, in the room, with that socket, as the
	// platform would.
	it.each(CLOSES)(
		"hears no edit or pointer from ann's socket once it %s",
		async (_name, code, bobStays, closes) => {
			const room = await seeded();
			const a = await open(room, admit("ann"));
			const b = await open(room, admit("bob"));
			const closed = closing(a.socket);

			await runInDurableObject(room, (instance, state) => {
				const ann = socketOf(state, "ann");
				closes(instance, ann);
				instance.webSocketMessage(ann, edit(0));
				instance.webSocketMessage(
					ann,
					JSON.stringify({ v: 1, t: "pointer", at: AT, x: 999, y: 999 }),
				);
			});

			expect(await closed).toBe(code);

			// Bob, still in the room unless it finished, has heard everything it relayed by then.
			if (bobStays) {
				await settled(b);
			}

			expect(b.frames.filter((frame) => frame.t === "edited")).toEqual([]);
			expect(
				b.frames.filter((frame) => frame.t === "pointer" && "x" in frame && frame.x === 999),
			).toEqual([]);

			expect(await room.documents()).toEqual([{ version: 1, block: 0, rev: 0, source: SEED }]);
		},
	);
});

describe("a room across code and wakes", () => {
	it("closes a socket kept in an earlier shape with 1012, and tells it nothing more", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		const closed = closing(a.socket);

		await runInDurableObject(room, (_i, state) => {
			for (const socket of state.getWebSockets()) {
				// SAFETY: a test rewrites the attachment the room wrote, less the one member.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as written by the room
				const held = socket.deserializeAttachment() as { readonly id: string };

				if (held.id === "ann") {
					socket.serializeAttachment({ ...held, until: undefined });
				}
			}
		});

		b.socket.send(edit(0));
		await b.heard((frame) => frame.t === "edited");
		expect(await closed).toBe(RECONNECT_ONTO_NEW_CODE);
		expect(a.frames.filter((frame) => frame.t === "edited")).toEqual([]);
	});

	it("closes a socket accepted by older code with 1012 on its next frame", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		const earlier = new Date(Date.parse(buildOf(env) ?? "") - 60_000).toISOString();
		const closed = closing(a.socket);

		await runInDurableObject(room, (_i, state) => {
			for (const socket of state.getWebSockets()) {
				// SAFETY: a test rewrites the attachment the room wrote, keeping its shape.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read as written by the room
				const held = socket.deserializeAttachment() as object;
				socket.serializeAttachment({ ...held, build: earlier });
			}
		});

		a.socket.send(JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 1 }));

		expect(await closed).toBe(RECONNECT_ONTO_NEW_CODE);
	});

	it("serves the next frame after a wake, with tones kept and documents and updates from SQLite", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		const tones = b.admitted.peers.map((peer) => `${peer.id}:${peer.tone}`);

		a.socket.send(edit(0));
		await a.heard((frame) => frame.t === "edited" && frame.at.rev === 1);
		a.socket.send(
			JSON.stringify({
				v: 1,
				t: "edit",
				at: at(1),
				changes: [{ from: 0, to: 0, insert: "y" }],
				says: "again",
			}),
		);
		await a.heard((frame) => frame.t === "edited" && frame.at.rev === 2);

		await evictDurableObject(room);

		const c = await open(room, admit("cy"));
		expect(
			c.admitted.peers
				.map((peer) => `${peer.id}:${peer.tone}`)
				.filter((each) => !each.startsWith("cy")),
		).toEqual(tones);

		c.socket.send(JSON.stringify({ v: 1, t: "hello", docs: [{ at: at(1) }] }));
		await settled(c);

		const edited = c.frames.filter((frame) => frame.t === "edited");
		expect(edited).toEqual([
			{
				v: 1,
				t: "edited",
				at: at(2),
				changes: [{ from: 0, to: 0, insert: "y" }],
				says: "again",
				by: "ann",
				client: a.admitted.client,
				past: true,
			},
		]);
		expect(c.frames.some((frame) => frame.t === "source")).toBe(false);

		const docs = await room.documents();
		expect(docs).toEqual([{ version: 1, block: 0, rev: 2, source: `yx${SEED}` }]);
	});

	it("keeps an agent through a wake, with its tone", async () => {
		const room = freshRoom();
		const a = await open(room, admit("ann"));
		await room.agent({ id: "a1", name: "Claude Code" }, true);
		const told = await a.heard((frame) => peersOf(frame).some((peer) => peer.id === "a1"));
		expect(peersOf(told).map((peer) => `${peer.id}:${peer.tone}`)).toEqual(["ann:0", "a1:1"]);
		const left = closing(a.socket);
		a.socket.close(1000, "bye");
		await left;
		await evictDurableObject(room);

		const b = await open(room, admit("bob"));
		expect(b.admitted.peers.map((peer) => `${peer.id}:${peer.tone}`)).toEqual(["bob:0", "a1:1"]);
	});
});

describe("a room's documents once it ends", () => {
	it("returns each document with its rev and source on finish, and closes every socket with 1000", async () => {
		const room = await seeded();
		await room.open([{ version: 1, block: 1, source: "c" }]);
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));
		a.socket.send(edit(0));
		await a.heard((frame) => frame.t === "edited");
		const closed = [closing(a.socket), closing(b.socket)];

		const docs = await room.finish();

		expect(docs).toEqual([
			{ version: 1, block: 0, rev: 1, source: `x${SEED}` },
			{ version: 1, block: 1, rev: 0, source: "c" },
		]);
		expect(await Promise.all(closed)).toEqual([1000, 1000]);
	});

	it("reads the documents and closes nothing", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		let closedAt: number | undefined;
		void closing(a.socket).then((code) => {
			closedAt = code;
		});
		a.socket.send(edit(0));
		await a.heard((frame) => frame.t === "edited");

		expect(await room.documents()).toEqual([{ version: 1, block: 0, rev: 1, source: `x${SEED}` }]);
		await settled(a);
		expect(closedAt).toBeUndefined();
	});
});

describe("a room's frozen round", () => {
	it("refuses edits to a frozen version, still relays a pointer, and holds through a wake until reset", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		const b = await open(room, admit("bob"));

		await room.freeze(1);
		a.socket.send(edit(0));
		await a.heard(
			(frame) => frame.t === "refused" && frame.reason === "stale" && frame.at?.block === 0,
		);
		a.socket.send(JSON.stringify({ v: 1, t: "pointer", at: AT, x: 1, y: 2 }));
		await b.heard((frame) => frame.t === "pointer");

		await evictDurableObject(room);
		a.frames.length = 0;
		a.socket.send(edit(0));
		await a.heard((frame) => frame.t === "refused" && frame.reason === "stale");

		await room.reset(2, [{ block: 0, source: "n" }]);
		a.socket.send(edit(0, 2));
		await expect(
			a.heard((frame) => frame.t === "edited" && frame.at.version === 2),
		).resolves.toMatchObject({ t: "edited" });
	});

	it("leaves a frozen version frozen as it is seeded again", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		await room.freeze(1);

		await room.open([
			{ version: 1, block: 0, source: SEED },
			{ version: 1, block: 1, source: "c" },
		]);
		a.socket.send(edit(0));
		await settled(a);

		expect(a.frames.filter((frame) => frame.t === "refused" && frame.at?.block === 0)).toEqual([
			{ v: 1, t: "refused", at: at(0), reason: "stale" },
		]);
		expect(await room.documents()).toEqual([
			{ version: 1, block: 0, rev: 0, source: SEED },
			{ version: 1, block: 1, rev: 0, source: "c" },
		]);
	});

	it("clears every other version's updates and freeze on reset", async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));
		a.socket.send(edit(0));
		await a.heard((frame) => frame.t === "edited");
		await room.freeze(1);

		await room.reset(2, [{ block: 0, source: "n" }]);

		const left = await runInDurableObject(room, (_i, state) => ({
			updates: state.storage.sql.exec("SELECT count(*) AS n FROM updates").one().n,
			frozen: state.storage.sql.exec("SELECT count(*) AS n FROM frozen").one().n,
		}));

		expect(left).toEqual({ updates: 0, frozen: 0 });
	});
});

describe("a room's update log", () => {
	it("holds the last RING_SIZE updates of a document", { timeout: 30_000 }, async () => {
		const room = await seeded();
		const a = await open(room, admit("ann"));

		// The room handles a socket's frames in order, so each edit finds the revision the one before
		// made.
		for (let rev = 0; rev <= RING_SIZE; rev += 1) {
			a.socket.send(
				JSON.stringify({
					v: 1,
					t: "edit",
					at: at(rev),
					changes: [{ from: 0, to: 0, insert: "z" }],
					says: "s",
				}),
			);
		}

		await a.heard((frame) => frame.t === "edited" && frame.at.rev === RING_SIZE + 1, 15_000);

		const rows = await runInDurableObject(room, (_i, state) =>
			state.storage.sql
				.exec<{ n: number; low: number }>(
					"SELECT count(*) AS n, min(rev) AS low FROM updates WHERE doc = 'v1.b0'",
				)
				.one(),
		);

		expect(rows).toEqual({ n: RING_SIZE, low: 2 });
	});
});

/** What a warning about an unreadable row writes. */
interface UnreadableLine {
	readonly event?: string;
	readonly "loopback.room.table"?: string;
}

describe("a room that finds a row it stored unreadable", () => {
	it("warns naming the table, and reads on without it: one event for a document, an update and an agent", async () => {
		const room = freshRoom();

		await runInDurableObject(room, (_i, state) => {
			const { sql } = state.storage;
			sql.exec("INSERT INTO documents VALUES ('v1.b1', 1, 1, 3, 'held')");
			sql.exec("INSERT INTO documents VALUES ('v2.b2', 2, 2, 'x', 'bad rev')");
			sql.exec("INSERT INTO updates VALUES ('v1.b1', 2, 'ann', 'c', 'why', 'not json')");
			sql.exec("INSERT INTO agents VALUES ('ag', 'Agent', 'not a tone')");
		});

		const warned = vi.spyOn(console, "warn");

		try {
			const ann = await open(room, admit("ann"));

			ann.socket.send(
				JSON.stringify({ v: 1, t: "hello", docs: [{ at: at(1, 1, 1) }, { at: at(0, 2, 2) }] }),
			);
			const source = await ann.heard((frame) => frame.t === "source");
			await settled(ann);
			const held = await runInDurableObject(room, (instance) => instance.documents());

			expect(source).toMatchObject({ at: at(3, 1, 1), source: "held" });
			expect(held.map((doc) => doc.block)).toEqual([1]);

			const lines = warned.mock.calls.map(([line]) => {
				const written: UnreadableLine | undefined = line;

				return written;
			});

			const unreadable = lines.flatMap((line) =>
				line?.event === EVENTS.roomRowUnreadable ? [line["loopback.room.table"]] : [],
			);

			// The document a hello names, and the documents the room reads; an update and an agent too.
			expect(unreadable.filter((table) => table === "documents").length).toBeGreaterThanOrEqual(2);
			expect(unreadable).toContain("updates");
			expect(unreadable).toContain("agents");
			expect(lines.map((line) => line?.event)).not.toContain(EVENTS.roomFrameFailed);
		} finally {
			warned.mockRestore();
		}
	});
});
