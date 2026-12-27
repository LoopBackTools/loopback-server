import type { Peer, ServerFrame, SourceAt } from "@loopbacktools/contract/room";
import { describe, expect, it } from "vitest";
import { make } from "../../../client/src/index.ts";
import type { RoomConnection } from "../../../client/src/index.ts";
import { drain, personStub } from "../core/stores.ts";
import {
	core,
	OWNER,
	api,
	fetchEdge,
	json,
	ORIGIN,
	question,
	reply,
	socketsThrough,
	TOKENS,
} from "./helpers.ts";
import type { SocketClass } from "./helpers.ts";

/**
 * The client's room (`LoopbackApi.room`) against the test Worker's own: each pass from
 * `POST /asks/{id}/room?owner=`, each socket opened with one through the edge's `fetch` onto the
 * room the thread's owner's store holds, and every frame as that room sends it. The client's own
 * tests (packages/client/test/room.test.ts) hold the timing of its reconnects to fake sockets.
 */

const at: SourceAt = { block: 0, version: 1, rev: 0 };

/**
 * How long a poll here waits for the room: ten seconds, where Vitest's one second ran out on a machine
 * of two CPUs with the room still connecting. A room that never opens still fails, ten seconds on.
 */
const ROOM_POLL = { timeout: 10_000 } as const;

/** A person's client, through the test Worker's edge, with each room pass it asks for and its sockets. */
const clientOf = (token: string) => {
	const Sockets = socketsThrough();
	const standIn: SocketClass = Sockets;
	const passes: Array<string> = [];

	const client = make({
		baseUrl: ORIGIN,
		token,
		fetch: (input, init) => {
			// oxlint-disable-next-line @nkzw/no-instanceof -- fetch's input is a string, a URL or a Request, told apart by their classes
			const url = input instanceof Request ? input.url : String(input);

			if (new URL(url).pathname.endsWith("/room")) {
				passes.push(url);
			}

			return fetchEdge(url, init);
		},
		// SAFETY: the client opens a socket with a URL and its protocols, listens on it, and sends,
		// closes and reads the state of it, which the stand-in's sockets do.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stand-in has the members of a WebSocket the client uses; giving it every member would answer, with what the stand-in made up, a call the client makes by mistake, which throws today
		WebSocket: standIn as typeof globalThis.WebSocket,
	});

	return { client, passes, sockets: Sockets.opened };
};

/** The owner's thread `askId`, as every call on it names it. */
const theirs = (askId: string) => ({ id: askId, owner: "owner" });

/** Who a room's peers are, by id, with whether each may edit and how many sockets each holds. */
const who = (peers: ReadonlyArray<Peer>) =>
	peers
		.map(({ id, canEdit, clients }) => ({ id, canEdit, sockets: clients.length }))
		.toSorted((a, b) => a.id.localeCompare(b.id));

/** Every frame of type `t` a connection hears, as it hears them. */
const hearing = <T extends ServerFrame["t"]>(room: RoomConnection, t: T) => {
	const heard: Array<Extract<ServerFrame, { t: T }>> = [];
	room.on(t, (frame) => heard.push(frame));

	return heard;
};

/** Shares the owner's thread with Ada, to decide or only to see, once the share is relayed. */
const shareWithAda = async (askId: string, canDecide: boolean) => {
	const shared = await api(
		`/asks/${askId}/audience?owner=owner`,
		json({ workspace: false, groups: [], people: ["ada"], canDecide }, "PUT"),
	);

	expect(shared.status).toBe(200);
	await drain(personStub("default", "owner"), "relay");
};

/** Waits as long as a reconnect would have taken, and more, so a test can say none came. */
const pastAReconnect = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 1200);
	});

const open = { status: "open" };

// Past the polls' ten seconds, so a slow room fails on its poll's own words, not the test's timeout.
describe("a thread's room, through the client", { timeout: 30_000 }, () => {
	it("joins it as the person, with its connection's id and who is in the room", async () => {
		const askId = await question("Join the room?");
		const owner = clientOf(TOKENS.owner.inbox);
		const room = owner.client.room(theirs(askId), { revs: () => [] });
		await expect.poll(() => room.state(), ROOM_POLL).toEqual(open);
		const client = room.client();
		expect(room.you()).toBe("owner");
		expect(client).toMatch(/^[\da-f-]{36}$/u);

		expect(room.peers()).toEqual([
			{
				id: "owner",
				name: "owner",
				kind: "person",
				tone: expect.any(Number),
				canEdit: true,
				clients: [client],
			},
		]);

		expect(owner.passes).toEqual([`${ORIGIN}/api/v1/asks/${askId}/room?owner=owner`]);
		room.close();
	});

	it("hears another connection's pointer, as the room names who sent it and from which socket", async () => {
		const askId = await question("Point at it together?");
		await shareWithAda(askId, false);
		const ownerRoom = clientOf(TOKENS.owner.inbox).client.room(theirs(askId), { revs: () => [] });
		await expect.poll(() => ownerRoom.state(), ROOM_POLL).toEqual(open);
		const adaRoom = clientOf(TOKENS.ada.inbox).client.room(theirs(askId), { revs: () => [] });
		await expect.poll(() => adaRoom.state(), ROOM_POLL).toEqual(open);

		await expect
			.poll(() => who(ownerRoom.peers()), ROOM_POLL)
			.toEqual([
				{ id: "ada", canEdit: false, sockets: 1 },
				{ id: "owner", canEdit: true, sockets: 1 },
			]);

		const heardByOwner = hearing(ownerRoom, "pointer");
		const heardByAda = hearing(adaRoom, "pointer");
		adaRoom.send({ v: 1, t: "pointer", at, x: 10, y: 20, saying: "This one?" });

		await expect
			.poll(() => heardByOwner, ROOM_POLL)
			.toEqual([
				{
					v: 1,
					t: "pointer",
					at,
					x: 10,
					y: 20,
					saying: "This one?",
					by: "ada",
					client: adaRoom.client(),
				},
			]);

		ownerRoom.send({ v: 1, t: "pointer", at, gone: true });

		await expect
			.poll(() => heardByAda, ROOM_POLL)
			.toEqual([{ v: 1, t: "pointer", at, gone: true, by: "owner", client: ownerRoom.client() }]);

		expect(heardByOwner).toHaveLength(1);
		adaRoom.close();
		ownerRoom.close();
	});

	it("comes back after its connection is lost, through a fresh pass, as a new client, saying hello with its documents as they are now", async () => {
		const askId = await question("Lose the connection?");
		const owner = clientOf(TOKENS.owner.inbox);
		let rev = 2;
		const room = owner.client.room(theirs(askId), { revs: () => [{ at: { ...at, rev } }] });
		const refused = hearing(room, "refused");
		await expect.poll(() => room.state(), ROOM_POLL).toEqual(open);
		// The room holds no such document, so it answers each hello as stale, naming the revision it
		// was told.
		await expect
			.poll(() => refused.map((frame) => [frame.reason, frame.at?.rev]), ROOM_POLL)
			.toEqual([["stale", 2]]);
		const first = room.client();

		rev = 5;
		owner.sockets[0]?.drop();
		await expect.poll(() => owner.passes, ROOM_POLL).toHaveLength(2);
		await expect.poll(() => room.state(), ROOM_POLL).toEqual(open);
		expect(room.client()).not.toBe(first);
		expect(owner.sockets).toHaveLength(2);

		await expect
			.poll(() => refused.map((frame) => [frame.reason, frame.at?.rev]), ROOM_POLL)
			.toEqual([
				["stale", 2],
				["stale", 5],
			]);

		await expect
			.poll(() => who(room.peers()), ROOM_POLL)
			.toEqual([{ id: "owner", canEdit: true, sockets: 1 }]);
		room.close();
	});

	it("is closed with 4001 when its access changes, and comes back only through a fresh pass: admitted as it may now be, or ended once refused", async () => {
		const askId = await question("Who may see it?");
		await shareWithAda(askId, false);
		const ada = clientOf(TOKENS.ada.inbox);
		const room = ada.client.room(theirs(askId), { revs: () => [] });
		await expect.poll(() => room.state(), ROOM_POLL).toEqual(open);
		expect(who(room.peers())).toEqual([{ id: "ada", canEdit: false, sockets: 1 }]);
		const first = room.client();

		// Shared with her by a group in the workspace's place: she still sees it, on a pass of her own.
		const made = await core().Groups_create(OWNER, { name: `Seeing ${crypto.randomUUID()}` });

		if (made.status !== 201) {
			throw new Error(`Not made: ${JSON.stringify(made.body)}`);
		}

		const group = made.body.id;
		expect((await core().Groups_setMembers(OWNER, { id: group, members: ["ada"] })).status).toBe(
			200,
		);

		const regrouped = await api(
			`/asks/${askId}/audience?owner=owner`,
			json({ workspace: false, groups: [group], canDecide: false }, "PUT"),
		);

		expect(regrouped.status).toBe(200);
		await expect.poll(() => ada.sockets[0]?.closedWith, ROOM_POLL).toBe(4001);
		await expect.poll(() => ada.passes, ROOM_POLL).toHaveLength(2);
		await expect
			.poll(() => room.client() !== undefined && room.client() !== first, ROOM_POLL)
			.toBe(true);
		expect(who(room.peers())).toEqual([{ id: "ada", canEdit: false, sockets: 1 }]);

		// Shared with her no more, the next pass is refused as no thread, and the connection ends.
		const unshared = await api(
			`/asks/${askId}/audience?owner=owner`,
			json({ workspace: false, groups: [], canDecide: false }, "PUT"),
		);

		expect(unshared.status).toBe(200);
		await expect.poll(() => ada.sockets[1]?.closedWith, ROOM_POLL).toBe(4001);
		await expect.poll(() => room.state().status, ROOM_POLL).toBe("ended");

		expect(room.state()).toMatchObject({
			status: "ended",
			reason: "refused",
			error: { status: 404, code: "not_found" },
		});

		expect(ada.passes).toHaveLength(3);
		await pastAReconnect();
		expect(ada.passes).toHaveLength(3);
		expect(ada.sockets).toHaveLength(2);
	});

	it("ends when its thread closes, and doesn't come back", async () => {
		const askId = await question("Close the thread?");
		const owner = clientOf(TOKENS.owner.inbox);
		const room = owner.client.room(theirs(askId), { revs: () => [] });
		await expect.poll(() => room.state(), ROOM_POLL).toEqual(open);
		expect((await reply(askId, { outcome: "dismissed" })).status).toBe(200);
		await expect
			.poll(() => room.state(), ROOM_POLL)
			.toEqual({ status: "ended", reason: "finished" });
		expect(owner.sockets[0]?.closedWith).toBe(1000);
		await pastAReconnect();
		expect(owner.passes).toHaveLength(1);
	});

	it("leaves the room when closed, and doesn't come back", async () => {
		const askId = await question("Leave the room?");
		await shareWithAda(askId, false);
		const ownerRoom = clientOf(TOKENS.owner.inbox).client.room(theirs(askId), { revs: () => [] });
		await expect.poll(() => ownerRoom.state(), ROOM_POLL).toEqual(open);
		const ada = clientOf(TOKENS.ada.inbox);
		const adaRoom = ada.client.room(theirs(askId), { revs: () => [] });
		await expect.poll(() => who(ownerRoom.peers()), ROOM_POLL).toHaveLength(2);

		adaRoom.close();
		expect(adaRoom.state()).toEqual({ status: "ended", reason: "closed" });
		expect(adaRoom.client()).toBeUndefined();
		await expect
			.poll(() => who(ownerRoom.peers()), ROOM_POLL)
			.toEqual([{ id: "owner", canEdit: true, sockets: 1 }]);
		await pastAReconnect();
		expect(ada.passes).toHaveLength(1);
		ownerRoom.close();
	});
});
