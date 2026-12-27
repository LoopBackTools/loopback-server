import { EVENTS_PROTOCOL, TICKET_PROTOCOL_PREFIX } from "@loopbacktools/contract";
import type { Peer, ServerFrame } from "@loopbacktools/contract/room";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { budgetsFor, unwrapTicket } from "../../src/edge/index.ts";
import type { Caller } from "../../src/rpc/index.ts";
import { begun, drain, personStub, spaceClientFor } from "../core/stores.ts";
import { api, BASE, core, deploy, fetchEdge, json, question, reply, TOKENS } from "./helpers.ts";
import type { Edge } from "./helpers.ts";
import { holdRoomSocket, releaseRoomSocket } from "../core/room-clock.ts";

/**
 * A thread's room is opened from the edge: an inbox asks for a pass into it
 * (`POST /asks/{id}/room?owner=`) and offers it on the event socket as it offers a feed's, and the
 * socket opens onto the room. The thread's owner is issued one, and so is someone it is shared with
 * who may see it, through the workspace's store; anyone else is told there is no such thread, a
 * closed thread has no room, and an agent's credential is refused before the core hears of it.
 */

/**
 * Asks for a pass into the room of the thread `askId`, held by `owner`, with `token`, of the test
 * Worker's edge unless another is given.
 */
const roomTicket = (
	askId: string,
	owner: string,
	token: string = TOKENS.owner.inbox,
	edge?: Edge,
) =>
	api(
		`/asks/${askId}/room?owner=${owner}`,
		edge === undefined ? { method: "POST", token } : { method: "POST", token, edge },
	);

/** The pass a response issued: a 201, carrying the ticket and when it runs out. */
const issuedBy = async (response: Response) => {
	expect(response.status).toBe(201);
	const issued: { readonly ticket: string; readonly expiresAt: string } = await response.json();

	return issued;
};

/**
 * The event socket's upgrade, offering `protocols`, as a browser offers them, through `edge` if
 * given.
 */
const upgrade = (protocols: string, edge?: Edge) =>
	fetchEdge(
		`${BASE}/events`,
		{ headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": protocols } },
		edge,
	);

/**
 * What a browser offers with a pass: the event socket's own subprotocol, and the pass beside it.
 */
const offering = (ticket: string) => `${EVENTS_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${ticket}`;

/** A socket's frames as they come, and a wait for the first that matches. */
const listen = (socket: WebSocket) => {
	const frames: Array<ServerFrame> = [];
	const waiting = new Set<() => void>();

	socket.addEventListener("message", (event) => {
		// SAFETY: a room sends the frames the contract declares, each as JSON.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a test reads what the room under test wrote
		frames.push(JSON.parse(String(event.data)) as ServerFrame);

		for (const wake of waiting) {
			wake();
		}
	});
	socket.accept();

	const heard = (matches: (frame: ServerFrame) => boolean) =>
		new Promise<ServerFrame>((resolve) => {
			const check = () => {
				const found = frames.find(matches);

				if (found !== undefined) {
					waiting.delete(check);
					resolve(found);
				}
			};

			waiting.add(check);
			check();
		});

	return { socket, heard };
};

/**
 * Opens the event socket with a room's pass, as a browser does: the socket answers with the
 * subprotocol it was offered, as a browser needs it to, and the room's first frame admits it.
 */
const enter = async (ticket: string, edge?: Edge) => {
	const response = await upgrade(offering(ticket), edge);
	expect(response.status).toBe(101);
	expect(response.headers.get("Sec-WebSocket-Protocol")).toBe(EVENTS_PROTOCOL);
	const { webSocket } = response;

	if (webSocket === null) {
		throw new Error("No socket.");
	}

	const listened = listen(webSocket);
	const admitted = await listened.heard((frame) => frame.t === "admitted");

	return { ...listened, admitted };
};

/** Who a frame says is in the room, by id, with whether each may edit. */
const inRoom = (frame: ServerFrame) =>
	(frame.t === "admitted" || frame.t === "peers" ? frame.peers : [])
		.map((peer: Peer) => ({ id: peer.id, name: peer.name, kind: peer.kind, canEdit: peer.canEdit }))
		.toSorted((a, b) => a.id.localeCompare(b.id));

const OWNER_PEER = { id: "owner", name: "owner", kind: "person", canEdit: true };

/** Shares the owner's thread with ada, who may decide it or only see it, and relays it. */
const sharedWithAda = async (askId: string, canDecide: boolean) => {
	const shared = await api(
		`/asks/${askId}/audience?owner=owner`,
		json({ workspace: false, groups: [], people: ["ada"], canDecide }, "PUT"),
	);

	expect(shared.status).toBe(200);
	await drain(personStub("default", "owner"), "relay");
};

/** A person of a fresh workspace, as the core is told of them. */
const callerIn = (space: string, person: string): Caller => ({
	space,
	actor: { id: person, name: person },
	role: "owner",
	freshUntil: "unbounded",
});

describe("a thread's room, from the edge", () => {
	it("issues the thread's owner a pass, which opens the event socket onto the room, able to edit, once", async () => {
		const askId = await question("Talk it over in the room?");
		const { ticket, expiresAt } = await issuedBy(await roomTicket(askId, "owner"));
		expect(unwrapTicket(ticket)?.workspace).toBe("default");
		expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());

		const owner = await enter(ticket);
		expect(owner.admitted).toMatchObject({ v: 1, t: "admitted", you: "owner" });
		expect(inRoom(owner.admitted)).toEqual([OWNER_PEER]);
		owner.socket.close();

		expect((await upgrade(offering(ticket))).status).toBe(401);
	});

	it("issues someone the thread is shared with to see a pass through the workspace's store, into the owner's room, unable to edit", async () => {
		const askId = await question("Shared into the room?");

		const shared = await api(
			`/asks/${askId}/audience?owner=owner`,
			json({ workspace: false, groups: [], people: ["ada"], canDecide: false }, "PUT"),
		);

		expect(shared.status).toBe(200);
		await drain(personStub("default", "owner"), "relay");
		const owner = await enter((await issuedBy(await roomTicket(askId, "owner"))).ticket);

		const ada = await enter(
			(await issuedBy(await roomTicket(askId, "owner", TOKENS.ada.inbox))).ticket,
		);

		const both = [{ id: "ada", name: "ada", kind: "person", canEdit: false }, OWNER_PEER];
		expect(ada.admitted).toMatchObject({ v: 1, t: "admitted", you: "ada" });
		expect(inRoom(ada.admitted)).toEqual(both);
		expect(inRoom(await owner.heard((frame) => inRoom(frame).length === 2))).toEqual(both);
		ada.socket.close();
		owner.socket.close();
	});

	it("issues someone the thread is shared with a pass into the owner's room, to see and not to edit, whatever an older page sent of deciding", async () => {
		const askId = await question("Seen in the room?");
		await sharedWithAda(askId, true);

		const ada = await enter(
			(await issuedBy(await roomTicket(askId, "owner", TOKENS.ada.inbox))).ticket,
		);

		expect(inRoom(ada.admitted)).toEqual([
			{ id: "ada", name: "ada", kind: "person", canEdit: false },
		]);
		ada.socket.close();
	});

	it("refuses a pass to someone the thread isn't shared with, and for a thread there is none of, as no thread", async () => {
		const askId = await question("Kept out of the room?");
		const refused = await roomTicket(askId, "owner", TOKENS.ada.inbox);
		expect(refused.status).toBe(404);
		expect(await refused.json()).toEqual({ code: "not_found", message: `No thread ${askId}.` });
		const missing = await roomTicket("missing", "owner");
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ code: "not_found", message: "No thread missing." });
	});

	it("refuses a pass into a closed thread's room, as it has none", async () => {
		const askId = await question("Closed before the room?");
		expect((await reply(askId, { outcome: "dismissed" })).status).toBe(200);
		const refused = await roomTicket(askId, "owner");
		expect(refused.status).toBe(409);

		expect(await refused.json()).toEqual({
			code: "ask.closed",
			message: "This thread is closed, so it has no room.",
		});
	});

	it("refuses someone a closed thread is shared with a pass into its room, as it has none, and not as no thread", async () => {
		const askId = await question("Closed before the sharee joins?");

		const shared = await api(
			`/asks/${askId}/audience?owner=owner`,
			json({ workspace: false, groups: [], people: ["ada"], canDecide: false }, "PUT"),
		);

		expect(shared.status).toBe(200);
		expect((await reply(askId, { outcome: "dismissed" })).status).toBe(200);
		await drain(personStub("default", "owner"), "relay");
		const refused = await roomTicket(askId, "owner", TOKENS.ada.inbox);
		expect(refused.status).toBe(409);

		expect(await refused.json()).toEqual({
			code: "ask.closed",
			message: "This thread is closed, so it has no room.",
		});
	});

	it("refuses an agent's credential, as only the person joins a thread's room", async () => {
		const askId = await question("Joined by an agent?");
		const refused = await roomTicket(askId, "owner", TOKENS.owner.agents);
		expect(refused.status).toBe(403);

		expect(await refused.json()).toEqual({
			code: "reply.not_a_person",
			message: "Only the person can join a thread's room: this credential is an agent's.",
		});
	});

	it("refuses the agent's credential of someone the thread is shared with, as it refuses the owner's", async () => {
		const askId = await question("Joined by a sharee's agent?");
		await sharedWithAda(askId, true);
		const refused = await roomTicket(askId, "owner", TOKENS.ada.agents);
		expect(refused.status).toBe(403);

		expect(await refused.json()).toEqual({
			code: "reply.not_a_person",
			message: "Only the person can join a thread's room: this credential is an agent's.",
		});
	});

	it("refuses a pass with 401 once the caller's removal from the workspace has begun", async () => {
		const askId = await question("Joined by someone leaving?");
		await sharedWithAda(askId, false);

		try {
			await Effect.runPromise(begun(spaceClientFor("default"), "ada"));
			const refused = await roomTicket(askId, "owner", TOKENS.ada.inbox);

			expect(refused.status).toBe(401);
			expect(await refused.json()).toMatchObject({ code: "auth.unauthorized" });
		} finally {
			// Her removal finished, so the workspace is as it was for the tests after.
			await core().removePerson("default", "ada");
		}
	});

	it("refuses a pass with 401 once the workspace's erasure has begun: the owner's and a sharee's alike, at once, and still once the erasure has reached the owner's store", async () => {
		const space = crypto.randomUUID();
		const ada = callerIn(space, "ada");
		const ben = callerIn(space, "ben");

		const opened = await core().askQuestion(
			ada,
			{ questions: [{ question: "Joined as the workspace goes?" }], project: "edge-test" },
			undefined,
			undefined,
			undefined,
		);

		if (opened.outcome !== "started") {
			throw new Error(opened.outcome);
		}

		const { askId: id } = opened;

		const shared = await core().Asks_setAudience(ada, {
			id,
			owner: "ada",
			workspace: false,
			groups: [],
			people: ["ben"],
			canDecide: false,
		});

		expect(shared.status).toBe(200);
		await drain(personStub(space, "ada"), "relay");

		const issue = (caller: Caller) =>
			core().RoomTickets_issue(caller, { id, owner: "ada", hz: 10, until: null });

		expect([(await issue(ada)).status, (await issue(ben)).status]).toEqual([201, 201]);
		const refused = { status: 401, body: { code: "auth.unauthorized" } };

		try {
			await Effect.runPromise(spaceClientFor(space).beginErase());
			expect(await issue(ben)).toMatchObject(refused);
			expect(await issue(ada)).toMatchObject(refused);
			await personStub(space, "ada").erase();
			expect(await issue(ada)).toMatchObject(refused);
		} finally {
			await core().erase(space);
		}
	});
});

/** When a socket closes, and with what code. */
const closing = (socket: WebSocket) =>
	new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});

/** Sends `count` pointers on a room socket back to back. */
const pointers = (socket: WebSocket, count: number) => {
	for (let x = 0; x < count; x += 1) {
		socket.send(
			JSON.stringify({ v: 1, t: "pointer", at: { block: 1, version: 1, rev: 0 }, x, y: 0 }),
		);
	}
};

/**
 * Waits until the room has handled what the socket sent before: its answer to a hello for a block
 * it doesn't hold.
 */
const settledOn = async (entered: Awaited<ReturnType<typeof enter>>) => {
	entered.socket.send(
		JSON.stringify({ v: 1, t: "hello", docs: [{ at: { version: 1, block: 999, rev: 0 } }] }),
	);
	await entered.heard((frame) => frame.t === "refused" && frame.at?.block === 999);
};

describe("a thread's room's frame rate, as the edge's budgets say it", () => {
	it("holds a room socket to Free's 10 pointer frames a second: past four times that in one second, it is closed with 1008", async () => {
		const askId = await question("Pointing fast on Free?");
		const owner = await enter((await issuedBy(await roomTicket(askId, "owner"))).ticket);
		const closed = closing(owner.socket);

		expect(owner.admitted).toMatchObject({ t: "admitted", hz: 10 });
		pointers(owner.socket, 41);

		expect(await closed).toBe(1008);
	});

	it("holds a room socket to Paid's 20 pointer frames a second: 41 at once leave it open, and past 80 it is closed with 1008", async () => {
		const edge = deploy({ budgets: () => budgetsFor("paid") });
		const askId = await question("Pointing fast on Paid?");

		const owner = await enter(
			(await issuedBy(await roomTicket(askId, "owner", TOKENS.owner.inbox, edge))).ticket,
			edge,
		);

		const closed = closing(owner.socket);
		let closedYet = false;
		void closed.then(() => {
			closedYet = true;
		});

		expect(owner.admitted).toMatchObject({ t: "admitted", hz: 20 });

		// Its frames are counted as of one moment, held, so all of them fall in one second's window,
		// however long the round trip between the two batches takes on a busy machine.
		const client = owner.admitted.t === "admitted" ? owner.admitted.client : "";
		holdRoomSocket(client, Date.now());

		try {
			pointers(owner.socket, 41);
			await settledOn(owner);
			expect(closedYet).toBe(false);
			pointers(owner.socket, 40);

			expect(await closed).toBe(1008);
		} finally {
			releaseRoomSocket(client);
		}
	});
});
