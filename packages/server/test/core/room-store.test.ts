import { RECONNECT_ONTO_NEW_CODE, UNSHARED } from "@loopbacktools/contract";
import type {
	Audience,
	Block,
	PermissionInput,
	PlanReviewInput,
	ReviewInput,
	TerminalAnsweredInput,
} from "@loopbacktools/contract";
import type { Peer, ServerFrame } from "@loopbacktools/contract/room";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect, Exit } from "effect";
import { describe, expect, it, vi } from "vitest";
import { ADMIT_HEADER } from "../../src/core/domain/room.ts";
import { ANSWER_MS } from "../../src/core/space/alarm.ts";
import { personName, personRef } from "../../src/core/space/rpc.ts";
import { buildOf } from "../../src/restart.ts";
import { EVENTS } from "../../src/log/events.ts";
import { eventsUpgrade } from "../../src/rpc/index.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { holdSleeps, holdWorkspace, releaseWorkspace } from "./clock.ts";
import { holdRoomSocket, releaseRoomSocket } from "./room-clock.ts";
import { HZ, listen, settled } from "./room-helpers.ts";
import {
	answerLeavingRooms,
	cutStoreAt,
	failNextRoomCall,
	failNextRoomOpen,
	failRoomBookkeeping,
	holdLeavingRooms,
	holdNextRoomDrop,
	holdNextRoomEnds,
	holdNextRoomOpen,
	refuseLeavingRooms,
	roomAgents,
	roomCountsIn,
	roomEnds,
	roomUpgrades,
	silenceLeavingRooms,
} from "./worker.ts";
import type { Room } from "./worker.ts";
import { drain, personClientFor, personStub, spaceClientFor, workspaceStub } from "./stores.ts";

/**
 * A live thread's room is a facet of its owner's store, which admits to it whoever may see the
 * thread, with a ticket the store issued, and drives it as the thread moves: the current version's
 * diagrams seed it, a new version resets it, a verdict freezes it, and closing the thread finishes
 * it. Whoever loses their access has their room socket closed with 4001. Every socket here is
 * opened as an edge opens a feed socket, with its ticket, through the core's entry point.
 */

const ADA = { id: "ada" };

/** Ada as the workspace's store reads her, in no group. */
const AS_ADA = { id: "ada", groups: [] };

const run = Effect.runPromise;

const SOURCE_A = "graph TD\n  a --> b";
const SOURCE_B = "graph LR\n  c --> d";

const diagram = (source: string): Block => ({ type: "diagram", syntax: "mermaid", source });

/** A review whose blocks 2 and 3 are diagrams, and block 1 is not. */
const REVIEWING: ReviewInput = {
	title: "The design",
	content: [{ type: "markdown", text: "Read this first." }, diagram(SOURCE_A), diagram(SOURCE_B)],
	project: "rooms",
};

/** A fresh workspace, and ada's store as her own calls reach it. */
const fresh = () => {
	const space = crypto.randomUUID();

	return { space, ada: personClientFor(space, "ada"), stub: personStub(space, "ada") };
};

type Ada = ReturnType<typeof fresh>["ada"];

/** Ada's agent opens a review, following it as a task so no call waits on it. */
const review = async (ada: Ada, input: ReviewInput = REVIEWING) =>
	(await run(ada.open({ actor: ADA, kind: "review", input, client: "Claude Code", asTask: true })))
		.id;

/** When a socket closes, and with what code. */
const closing = (socket: WebSocket) =>
	new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});

/**
 * How a socket stands once `ms` have passed: the code it closed with by then, or open. A test that
 * awaits a close a fix makes reads, without the fix, that it stayed open.
 */
const closedWithin = (closed: Promise<number>, ms = 2000) =>
	Promise.race([
		closed,
		new Promise<"open">((resolve) => {
			setTimeout(() => resolve("open"), ms);
		}),
	]);

/** What the core's entry point answers a room socket's upgrade with this ticket. */
const upgradeWith = (ticket: { readonly storeRef: string; readonly secret: string }) =>
	core().fetch(eventsUpgrade(`${ticket.storeRef}.${ticket.secret}`, { Upgrade: "websocket" }));

/** A room socket opened with a ticket, admitted, and listened to. */
const enter = async (ticket: { readonly storeRef: string; readonly secret: string }) => {
	const response = await upgradeWith(ticket);
	expect(response.status).toBe(101);
	const { webSocket } = response;

	if (webSocket === null) {
		throw new Error("No socket.");
	}

	const closed = closing(webSocket);
	const opened = listen(webSocket);
	const admitted = await opened.heard((frame) => frame.t === "admitted");

	if (admitted.t !== "admitted") {
		throw new Error("unreachable");
	}

	return { ...opened, admitted, closed };
};

type Entered = Awaited<ReturnType<typeof enter>>;

/** Ada's own room socket on her thread. */
const adaEnters = async (ada: Ada, askId: string) =>
	enter(await run(ada.roomTicket(askId, "Ada", HZ)));

/**
 * Bo's room socket on ada's thread, his ticket asked for through the workspace's store, at `hz`.
 */
const boTicket = (space: string, askId: string, hz = HZ) =>
	run(spaceClientFor(space, { id: "bo", groups: [] }).roomTicketTheirs("ada", askId, "Bo", hz));

const peersOf = (frame: ServerFrame): ReadonlyArray<Peer> =>
	frame.t === "peers" || frame.t === "admitted" ? frame.peers : [];

/**
 * Asks for a document of each block at a revision the room doesn't hold, so it sends each source.
 */
const hello = (socket: Entered, version: number, blocks: ReadonlyArray<number>) => {
	socket.socket.send(
		JSON.stringify({
			v: 1,
			t: "hello",
			docs: blocks.map((block) => ({ at: { version, block, rev: 1 } })),
		}),
	);
};

const edit = (socket: Entered, version: number, block: number, rev: number) => {
	socket.socket.send(
		JSON.stringify({
			v: 1,
			t: "edit",
			at: { version, block, rev },
			changes: [{ from: 0, to: 0, insert: "x" }],
			says: "a start",
		}),
	);
};

/** An audience of the people named, who may only see. */
const named = (people: ReadonlyArray<string>): Audience => ({
	workspace: false,
	groups: [],
	people: [...people],
	canDecide: false,
});

const sharedWithBo = (canDecide: boolean): Audience => ({
	workspace: false,
	groups: [],
	people: ["bo"],
	canDecide,
});

/**
 * Ada shares her thread with bo by name, and her store relays it, so the workspace's store points
 * him at it, as a sharee's pass onto its room needs.
 */
const shareWithBo = async (space: string, ada: Ada, askId: string, canDecide: boolean) => {
	await run(ada.setAudience(askId, sharedWithBo(canDecide), ADA, true, { bo: 0 }));
	await drain(personStub(space, "ada"), "relay");
};

/** Whether ada's thread's room is live, as her store's flag on it says. */
const liveIn = (stub: ReturnType<typeof personStub>, askId: string) =>
	runInDurableObject(
		stub,
		(_object, state) =>
			state.storage.sql
				.exec<{ live: number }>("SELECT room_live AS live FROM asks WHERE id = ?", askId)
				.one().live,
	);

/** The thread's room, as its owner's store reaches it: a facet of the store. */
const roomIn = (state: DurableObjectState, askId: string) =>
	state.facets.get<Room>(`room:${askId}`, () => ({ class: state.exports.Room }));

/** The documents the thread's room holds now: none, once the store deleted it. */
const heldIn = (stub: ReturnType<typeof personStub>, askId: string) =>
	runInDurableObject(stub, (_object, state) => roomIn(state, askId).documents());

/** How many threads ada's store holds: none once it is erased. */
const asksIn = (stub: ReturnType<typeof personStub>) =>
	runInDurableObject(
		stub,
		(_object, state) =>
			state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM asks").one().n,
	);

const DAY = 24 * 60 * 60_000;

/**
 * Runs ada's store's alarm with its clock held past the millisecond a finished room's deletion is due
 * at (`owing`), then lets the clock go: the alarm, in a call of its own, deletes the room.
 */
const deleting = async (space: string, stub: ReturnType<typeof personStub>) => {
	holdWorkspace(space, Date.now() + 1);

	try {
		await runDurableObjectAlarm(stub);
	} finally {
		releaseWorkspace(space);
	}
};

/**
 * Erases ada's store as the core does (`Spaces.erase`): one call, as ada, finishes its rooms, and
 * the next erases it, deleting them.
 */
const erasing = async (ada: Ada, stub: ReturnType<typeof personStub>) => {
	await run(ada.finishRooms());
	await stub.erase();
};

/** A plan Claude Code's plan mode would leave with, from its hook, in ada's session. */
const planned = (plan: string): PlanReviewInput => ({
	plan,
	planFile: "/rooms/plan.md",
	session: "session-1",
	cwd: "/rooms",
});

/** A permission prompt, as the plugin's hook passes it on from ada's main agent. */
const PROMPT: PermissionInput = {
	tool: "Bash",
	input: JSON.stringify({ command: "pnpm test", description: "Run the tests" }),
	session: "session-1",
	agent: "",
	cwd: "/rooms",
};

/** The end of that agent's turn, as its Stop hook sends it. */
const TURN_ENDED: TerminalAnsweredInput = { event: "turn", session: PROMPT.session };

/**
 * How soon a group change's leave closes the room socket of someone it took out, when every owner's
 * store answers: the change sets the workspace's store's alarm for its own moment, so the code adds
 * no wait, and this is the platform's alarm and the calls it makes, with room for a loaded machine.
 */
const LEAVE_LANDS_WITHIN_MS = 2000;

/** A person's workspace inbox socket, opened with a ticket the workspace's store issued them. */
const workspaceSocket = async (space: string, person: string) => {
	const ticket = await run(spaceClientFor(space, { id: person, groups: [] }).issueTicket(person));
	const response = await upgradeWith(ticket);
	expect(response.status).toBe(101);
	const { webSocket } = response;

	if (webSocket === null) {
		throw new Error("No socket.");
	}

	const closed = closing(webSocket);
	webSocket.accept();

	return { socket: webSocket, closed };
};

/** Bo in a group of the workspace's, which ada's thread is shared with, its pointer relayed. */
const sharedWithBosGroup = async (space: string, ada: Ada, askId: string) => {
	const workspace = spaceClientFor(space, AS_ADA);
	const group = await run(workspace.createGroup("Design"));
	await run(workspace.setMembers(group.id, ["bo"]));
	await run(
		ada.setAudience(askId, { workspace: false, groups: [group.id], canDecide: false }, ADA, true),
	);
	await drain(personStub(space, "ada"), "relay");

	return group.id;
};

describe("a thread's room, as its owner's store holds it", () => {
	it("admits the owner with a ticket her store issued, by her name, able to edit", async () => {
		const { ada } = fresh();
		const askId = await review(ada);

		const socket = await adaEnters(ada, askId);

		expect(socket.admitted.you).toBe("ada");
		expect(socket.admitted.hz).toBe(HZ);
		expect(socket.admitted.peers).toEqual([
			{
				id: "ada",
				name: "Ada",
				kind: "person",
				tone: 0,
				canEdit: true,
				clients: [socket.admitted.client],
			},
		]);
		socket.socket.close();
	});

	it("seeds the room with the current version's diagrams at revision 0, and no other block", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);

		hello(socket, 1, [1, 2, 3]);

		const [a, b] = await Promise.all([
			socket.heard((frame) => frame.t === "source" && frame.at.block === 2),
			socket.heard((frame) => frame.t === "source" && frame.at.block === 3),
		]);

		expect(a).toEqual({
			v: 1,
			t: "source",
			at: { version: 1, block: 2, rev: 0 },
			source: SOURCE_A,
		});
		expect(b).toEqual({
			v: 1,
			t: "source",
			at: { version: 1, block: 3, rev: 0 },
			source: SOURCE_B,
		});
		await socket.heard((frame) => frame.t === "refused" && frame.at?.block === 1);
		socket.socket.close();
	});

	it("seeds an update's diagrams, and admits to a question's room, which holds none", async () => {
		const { ada } = fresh();

		const update = await run(
			ada.open({
				actor: ADA,
				kind: "update",
				input: { title: "Where it stands", content: [diagram(SOURCE_B)], project: "rooms" },
				asTask: true,
			}),
		);

		const onUpdate = await adaEnters(ada, update.id);
		hello(onUpdate, 1, [1]);
		expect(await onUpdate.heard((frame) => frame.t === "source")).toMatchObject({
			at: { version: 1, block: 1, rev: 0 },
			source: SOURCE_B,
		});

		const question = await run(
			ada.open({
				actor: ADA,
				kind: "question",
				input: {
					questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }],
					project: "rooms",
				},
				asTask: true,
			}),
		);

		const onQuestion = await adaEnters(ada, question.id);
		hello(onQuestion, 1, [1]);
		await onQuestion.heard((frame) => frame.t === "refused" && frame.at?.block === 1);

		onUpdate.socket.close();
		onQuestion.socket.close();
	});

	it("admits a sharee who may only see, through the workspace's store, unable to edit", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const owner = await adaEnters(ada, askId);

		const bo = await enter(await boTicket(space, askId));

		expect(bo.admitted.you).toBe("bo");
		expect(peersOf(bo.admitted).find((peer) => peer.id === "bo")).toMatchObject({
			name: "Bo",
			kind: "person",
			canEdit: false,
		});

		hello(bo, 1, [2]);
		await bo.heard((frame) => frame.t === "source" && frame.at.block === 2);
		edit(bo, 1, 2, 0);
		expect(
			await bo.heard((frame) => frame.t === "refused" && frame.reason === "cannot-edit"),
		).toBeDefined();

		owner.socket.close();
		bo.socket.close();
	});

	it("holds a sharee's presence to the rate their pass was issued at, through the workspace's store", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);

		const bo = await enter(await boTicket(space, askId, 20));

		expect(bo.admitted.hz).toBe(20);
		bo.socket.close();
	});

	it("admits a sharee unable to edit, though an older page shared the thread as one they may decide", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, true);

		const bo = await enter(await boTicket(space, askId));

		expect(peersOf(bo.admitted).find((peer) => peer.id === "bo")?.canEdit).toBe(false);
		bo.socket.close();
	});

	it("issues no ticket to someone the thread isn't shared with", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);

		const refused = await run(
			Effect.flip(
				spaceClientFor(space, { id: "cy", groups: [] }).roomTicketTheirs("ada", askId, "Cy", HZ),
			),
		);

		expect(refused._tag).toBe("AskNotFound");
	});

	it("issues a sharee no pass until the workspace's store points them at the thread", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		// The relay is due a day out, so the pointer lands only as the test runs it.
		holdWorkspace(space, Date.now() + DAY);

		try {
			await run(ada.setAudience(askId, sharedWithBo(false), ADA, true, { bo: 0 }));

			const early = await run(
				Effect.flip(
					spaceClientFor(space, { id: "bo", groups: [] }).roomTicketTheirs("ada", askId, "Bo", HZ),
				),
			);

			expect(early._tag).toBe("AskNotFound");
			await drain(stub, "relay");
			const bo = await enter(await boTicket(space, askId));
			expect(bo.admitted.you).toBe("bo");
			bo.socket.close();
		} finally {
			releaseWorkspace(space);
		}
	});

	it("issues no pass from the owner's store to someone it no longer lets see the thread, though the workspace's store still points them at it", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		// The unshare's relay is due a day out, so the workspace's store still points bo at the thread.
		holdWorkspace(space, Date.now() + DAY);

		try {
			await run(ada.setAudience(askId, UNSHARED, ADA, true));

			const refused = await run(
				Effect.flip(
					spaceClientFor(space, { id: "bo", groups: [] }).roomTicketTheirs("ada", askId, "Bo", HZ),
				),
			);

			expect(refused._tag).toBe("AskNotFound");
		} finally {
			releaseWorkspace(space);
		}
	});

	it("admits no one their ticket names once they may no longer see the thread", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const ticket = await boTicket(space, askId);

		await run(ada.setAudience(askId, UNSHARED, ADA, true));

		expect((await upgradeWith(ticket)).status).toBe(401);
	});

	it("admits someone whose gate gives a name too long for the room, under its first 100 characters", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		// Each a pair of UTF-16 units, so cutting units rather than characters would show 50.
		const name = "\u{1D49C}".repeat(20_000);

		const issued = await core().RoomTickets_issue(
			{ ...callerFor("ada", space), actor: { id: "ada", name } },
			{ id: askId, owner: "ada", hz: HZ, until: null },
		);

		if (issued.status !== 201) {
			throw new Error(`No pass: ${issued.status}`);
		}

		const [storeRef = "", secret = ""] = issued.body.ticket.split(".");
		const response = await upgradeWith({ storeRef, secret });
		expect(response.status).toBe(101);
		const { webSocket } = response;

		if (webSocket === null) {
			throw new Error("No socket.");
		}

		const socket = listen(webSocket);
		const admitted = await socket.heard((frame) => frame.t === "admitted");
		expect(peersOf(admitted).map((peer) => peer.name)).toEqual(["\u{1D49C}".repeat(100)]);
		webSocket.close();
	});

	it("refuses a pass for a name longer than a room shows, as its store reads its arguments", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const workspace = spaceClientFor(space, { id: "bo", groups: [] });

		expect(
			Exit.isFailure(await Effect.runPromiseExit(ada.roomTicket(askId, "a".repeat(101), HZ))),
		).toBe(true);
		expect(
			Exit.isFailure(
				await Effect.runPromiseExit(workspace.roomTicketTheirs("ada", askId, "b".repeat(101), HZ)),
			),
		).toBe(true);
		expect(
			Exit.isSuccess(await Effect.runPromiseExit(ada.roomTicket(askId, "a".repeat(100), HZ))),
		).toBe(true);
	});

	it("hands the room none of the upgrade's own headers, an admit among them", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const ticket = await boTicket(space, askId);
		const forged = { id: "ada", name: "Not Bo", kind: "person", canEdit: true, epoch: 0 };

		const response = await stub.fetch(`http://space/events?ticket=${ticket.secret}`, {
			headers: {
				Upgrade: "websocket",
				[ADMIT_HEADER]: JSON.stringify(forged),
				Cookie: "session=1",
			},
		});

		expect(response.status).toBe(101);
		const { webSocket } = response;

		if (webSocket === null) {
			throw new Error("No socket.");
		}

		const bo = listen(webSocket);
		const admitted = await bo.heard((frame) => frame.t === "admitted");
		expect(admitted).toMatchObject({ you: "bo" });
		expect(peersOf(admitted)).toEqual([
			expect.objectContaining({ id: "bo", name: "Bo", canEdit: false }),
		]);
		expect(roomUpgrades.at(-1)).toEqual(["upgrade", ADMIT_HEADER]);
		webSocket.close();
	});
});

describe("a thread's room as access changes", () => {
	it("closes the room socket of a sharee the owner unshares with 4001, and no one else's", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const owner = await adaEnters(ada, askId);
		const bo = await enter(await boTicket(space, askId));
		let ownerClosed = false;
		void owner.closed.then(() => {
			ownerClosed = true;
		});

		await run(ada.setAudience(askId, UNSHARED, ADA, true));

		expect(await bo.closed).toBe(4001);
		await settled(owner);
		expect(ownerClosed).toBe(false);
		owner.socket.close();
	});

	it("closes the room socket of a sharee their removal from the workspace takes out of the thread's audience", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const bo = await enter(await boTicket(space, askId));

		await run(ada.removeSharee("bo", [askId], 1));

		expect(await closedWithin(bo.closed)).toBe(4001);
	});

	it("closes the room socket of a sharee the owner's relay lets go, as the workspace's store points them at nothing once their removal began", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const bo = await enter(await boTicket(space, askId));
		// The removal's own close of his room sockets never reaches ada's store.
		refuseLeavingRooms(space);

		try {
			expect(
				Exit.isFailure(
					await Effect.runPromiseExit(spaceClientFor(space, AS_ADA).beginRemoval("bo", 1)),
				),
			).toBe(true);
		} finally {
			answerLeavingRooms(space);
		}

		expect(await closedWithin(bo.closed, 500)).toBe("open");
		await run(
			ada.update({
				askId,
				content: [{ type: "markdown", text: "Read this first." }, diagram(SOURCE_B)],
			}),
		);
		await drain(personStub(space, "ada"), "relay");

		expect(await closedWithin(bo.closed)).toBe(4001);
	});

	it("closes the room socket of a sharee the owner unshares once her store's alarm has run, when the room's drop failed", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const bo = await enter(await boTicket(space, askId));
		failNextRoomCall("drop");

		await run(ada.setAudience(askId, UNSHARED, ADA, true));
		await runDurableObjectAlarm(stub);

		expect(await closedWithin(bo.closed)).toBe(4001);
	});

	it("keeps a close owed while one was being paid, and pays it as the store's alarm runs again", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		// The store's alarm runs only as the test runs it.
		holdWorkspace(space, Date.now() + DAY);

		try {
			await run(ada.setAudience(askId, named(["bo", "cy"]), ADA, true, { bo: 0, cy: 0 }));
			await drain(stub, "relay");
			const bo = await enter(await boTicket(space, askId));
			failNextRoomCall("drop");
			await run(ada.setAudience(askId, named(["cy"]), ADA, true, { cy: 0 }));

			// The alarm closes every socket but the owner's, and the store waits on the room's answer.
			const hold = holdNextRoomDrop();
			const paying = runDurableObjectAlarm(stub);
			await hold.reached;
			expect(await bo.closed).toBe(4001);

			// Meanwhile cy is admitted, and unshared, and the room's close of his socket fails.
			const cy = await enter(
				await run(
					spaceClientFor(space, { id: "cy", groups: [] }).roomTicketTheirs("ada", askId, "Cy", HZ),
				),
			);

			failNextRoomCall("drop");
			await run(ada.setAudience(askId, UNSHARED, ADA, true));
			hold.release();
			await paying;

			await runDurableObjectAlarm(stub);
			expect(await closedWithin(cy.closed)).toBe(4001);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("closes every sharee's room socket when a group the thread was shared with is taken off it", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await sharedWithBosGroup(space, ada, askId);
		const owner = await adaEnters(ada, askId);
		const bo = await enter(await boTicket(space, askId));
		let ownerClosed = false;
		void owner.closed.then(() => {
			ownerClosed = true;
		});

		await run(ada.setAudience(askId, UNSHARED, ADA, true));

		expect(await bo.closed).toBe(4001);
		await settled(owner);
		expect(ownerClosed).toBe(false);
		owner.socket.close();
	});

	it("keeps a sharee's room socket open as the thread is shared with them again, whatever an older page says of deciding", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const bo = await enter(await boTicket(space, askId));

		await run(ada.setAudience(askId, sharedWithBo(true), ADA, true));
		await run(ada.setAudience(askId, sharedWithBo(false), ADA, true));

		expect(await closedWithin(bo.closed, 500)).toBe("open");
		hello(bo, 1, [2]);
		await bo.heard((frame) => frame.t === "source" && frame.at.block === 2);
		edit(bo, 1, 2, 0);
		await bo.heard((frame) => frame.t === "refused" && frame.reason === "cannot-edit");
		bo.socket.close();
	});

	it("closes a sharee's room socket within 2 s of their leaving the group it was shared with, as the workspace's store's alarm delivers the leave at once", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);
		const bo = await enter(await boTicket(space, askId));

		await run(spaceClientFor(space, AS_ADA).setMembers(group, []));

		expect(await closedWithin(bo.closed, LEAVE_LANDS_WITHIN_MS)).toBe(4001);
	});

	it("leaves open the room socket of someone added to a group the thread is shared with", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const group = (await run(spaceClientFor(space, AS_ADA).createGroup("Design"))).id;
		await run(
			ada.setAudience(
				askId,
				{ workspace: false, groups: [group], people: ["bo"], canDecide: false },
				ADA,
				true,
				{ bo: 0 },
			),
		);
		await drain(personStub(space, "ada"), "relay");
		const bo = await enter(await boTicket(space, askId));

		await run(spaceClientFor(space, AS_ADA).setMembers(group, ["bo"]));

		expect(await closedWithin(bo.closed, 1000)).toBe("open");
		bo.socket.close();
	});

	it("closes the room socket of someone who leaves a group once the workspace's store's alarm has run, when the owner's store didn't answer, trying it again within 10 s", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);
		const bo = await enter(await boTicket(space, askId));
		const at = Date.now() + DAY;
		// The workspace's store's alarm runs only as the test runs it.
		holdWorkspace(space, at);
		refuseLeavingRooms(space);

		try {
			await run(spaceClientFor(space, AS_ADA).setMembers(group, []));
			await runDurableObjectAlarm(workspaceStub(space));
		} finally {
			answerLeavingRooms(space);
		}

		// The first back-off, spread: over half of 10 s, and no more than 10 s.
		const retry =
			(await runInDurableObject(workspaceStub(space), (_object, state) =>
				state.storage.getAlarm(),
			)) ?? 0;

		expect(retry).toBeGreaterThan(at + 5000);
		expect(retry).toBeLessThanOrEqual(at + 10_000);
		holdWorkspace(space, at + 60_000);

		try {
			await runDurableObjectAlarm(workspaceStub(space));
			expect(await closedWithin(bo.closed)).toBe(4001);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("changes a group's members without waiting on the owners' stores of the threads shared with it", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);
		const bo = await enter(await boTicket(space, askId));
		const release = holdLeavingRooms(space);

		try {
			const answered = await Promise.race([
				run(spaceClientFor(space, AS_ADA).setMembers(group, [])).then(() => "answered"),
				new Promise<"waiting">((resolve) => {
					setTimeout(() => resolve("waiting"), 2000);
				}),
			]);

			expect(answered).toBe("answered");
		} finally {
			release();
		}

		expect(await bo.closed).toBe(4001);
	});

	it("closes the room sockets on another owner's threads while one owner's store never answers, and asks that store again once its time is up", async () => {
		const { space, ada } = fresh();
		const cy = personClientFor(space, "cy");
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);

		const { id: cysId } = await run(
			cy.open({
				actor: { id: "cy" },
				kind: "review",
				input: REVIEWING,
				client: "Claude Code",
				asTask: true,
			}),
		);

		await run(
			cy.setAudience(
				cysId,
				{ workspace: false, groups: [group], canDecide: false },
				{ id: "cy" },
				true,
			),
		);
		await drain(personStub(space, "cy"), "relay");

		const onAdas = await enter(await boTicket(space, askId));

		const onCys = await enter(
			await run(
				spaceClientFor(space, { id: "bo", groups: [] }).roomTicketTheirs("cy", cysId, "Bo", HZ),
			),
		);

		const at = Date.now() + DAY;
		// The workspace's store's alarm runs only as the test runs it.
		holdWorkspace(space, at);
		const answers = silenceLeavingRooms(personName(space, "ada"));
		const sleeps = holdSleeps(space);

		try {
			await run(spaceClientFor(space, AS_ADA).setMembers(group, []));
			const ran = runDurableObjectAlarm(workspaceStub(space));

			// Cy's store is reached in the same round, though Ada's is silent.
			expect(await closedWithin(onCys.closed)).toBe(4001);
			expect(sleeps.asked).toContain(ANSWER_MS);
			sleeps.end();
			await ran;
			expect(await closedWithin(onAdas.closed, 100)).toBe("open");

			// The first back-off, spread: over half of 10 s, and no more than 10 s.
			const retry =
				(await runInDurableObject(workspaceStub(space), (_object, state) =>
					state.storage.getAlarm(),
				)) ?? 0;

			expect(retry).toBeGreaterThan(at + 5000);
			expect(retry).toBeLessThanOrEqual(at + 10_000);

			answers();
			holdWorkspace(space, at + 60_000);
			await runDurableObjectAlarm(workspaceStub(space));
			expect(await closedWithin(onAdas.closed)).toBe(4001);
		} finally {
			answers();
			sleeps.end();
			releaseWorkspace(space);
		}
	});

	it("closes the room socket of each member of a group the thread was shared with as the group is removed, and not the owner's", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);
		const owner = await adaEnters(ada, askId);
		const bo = await enter(await boTicket(space, askId));
		let ownerClosed = false;
		void owner.closed.then(() => {
			ownerClosed = true;
		});

		expect(await run(spaceClientFor(space, AS_ADA).removeGroup(group))).toBe(true);

		expect(await bo.closed).toBe(4001);
		await settled(owner);
		expect(ownerClosed).toBe(false);
		owner.socket.close();
	});

	it("admits no one with a pass issued before they left the group the thread was shared with, once the leave reached its owner's store", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);
		const ticket = await boTicket(space, askId);
		// The workspace's store's alarm, which delivers the leave, runs only as the test runs it.
		holdWorkspace(space, Date.now() + DAY);

		try {
			await run(spaceClientFor(space, AS_ADA).setMembers(group, []));
			expect(await runDurableObjectAlarm(workspaceStub(space))).toBe(true);
		} finally {
			releaseWorkspace(space);
		}

		expect((await upgradeWith(ticket)).status).toBe(401);
	});

	it("closes a sharee's room socket as their removal from the workspace begins", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await sharedWithBosGroup(space, ada, askId);
		const bo = await enter(await boTicket(space, askId));

		await run(spaceClientFor(space, AS_ADA).beginRemoval("bo", 1));

		expect(await bo.closed).toBe(4001);
	});

	it("closes the room socket of someone a thread is shared with by the workspace as their removal begins", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await run(ada.setAudience(askId, { workspace: true, groups: [], canDecide: false }, ADA, true));
		await drain(personStub(space, "ada"), "relay");
		const bo = await enter(await boTicket(space, askId));

		await run(spaceClientFor(space, AS_ADA).beginRemoval("bo", 1));

		expect(await closedWithin(bo.closed)).toBe(4001);
	});

	it("takes a removal's own side whole though an owner's store doesn't answer, and closes their room socket as it runs again", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);
		const bo = await enter(await boTicket(space, askId));
		const inbox = await workspaceSocket(space, "bo");
		const workspace = spaceClientFor(space, AS_ADA);
		refuseLeavingRooms(space);

		try {
			expect(Exit.isFailure(await Effect.runPromiseExit(workspace.beginRemoval("bo", 1)))).toBe(
				true,
			);
			expect(await inbox.closed).toBe(4001);

			const groups = await run(workspace.listGroups());
			expect(groups.find((each) => each.id === group)?.members).toEqual([]);
		} finally {
			answerLeavingRooms(space);
		}

		await run(workspace.beginRemoval("bo", 1));

		expect(await bo.closed).toBe(4001);
	});

	it("closes the socket of a sharee the owner unshares while it is admitted, their access read before", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const ticket = await boTicket(space, askId);
		const hold = holdNextRoomOpen();
		const entering = enter(ticket);
		await hold.reached;

		await run(ada.setAudience(askId, UNSHARED, ADA, true));
		hold.release();

		expect(await (await entering).closed).toBe(4001);
	});

	it("closes the socket of a sharee who leaves the group while it is admitted, their access read before", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);
		const ticket = await boTicket(space, askId);
		const hold = holdNextRoomOpen();
		const entering = enter(ticket);
		await hold.reached;

		await run(spaceClientFor(space, AS_ADA).setMembers(group, []));
		hold.release();

		expect(await (await entering).closed).toBe(4001);
	});
});

/** What the warning of an erasure that couldn't end its rooms writes. */
interface UnfinishedLine {
	readonly event?: string;
	readonly "loopback.store.ref"?: string;
	readonly "loopback.erasure.retries"?: boolean;
}

describe("a thread's room as the thread moves", () => {
	it("lists the agent waiting on the thread, and takes it out once its wait ends", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);

		const waited = await stub.fetch(`http://space/wait/${askId}/0`, {
			headers: { Upgrade: "websocket" },
		});

		expect(waited.status).toBe(101);
		const wait = waited.webSocket;

		if (wait === null) {
			throw new Error("No wait.");
		}

		wait.accept();

		const joined = await socket.heard((frame) =>
			peersOf(frame).some((peer) => peer.kind === "agent"),
		);

		expect(peersOf(joined).find((peer) => peer.kind === "agent")).toMatchObject({
			name: "Claude Code",
			canEdit: false,
			clients: [],
		});

		wait.close();

		const after = socket.heardAfter(joined);

		await socket.heard(
			(frame) =>
				frame.t === "peers" && after(frame) && frame.peers.every((peer) => peer.kind !== "agent"),
		);

		socket.socket.close();
	});

	it("lists an agent already waiting as the room opens", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);

		const waited = await stub.fetch(`http://space/wait/${askId}/0`, {
			headers: { Upgrade: "websocket" },
		});

		waited.webSocket?.accept();

		const socket = await adaEnters(ada, askId);

		expect(
			peersOf(socket.admitted)
				.map((peer) => peer.kind)
				.toSorted(),
		).toEqual(["agent", "person"]);
		socket.socket.close();
		waited.webSocket?.close();
	});

	it("takes out an agent its room still lists once it no longer waits, as someone is admitted", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const first = await adaEnters(ada, askId);
		first.socket.close();
		// As a room is left listing an agent whose last wait's close never reached it.
		await runInDurableObject(stub, (_object, state) =>
			roomIn(state, askId).agent({ id: "agent:ada", name: "Claude Code" }, true),
		);

		const socket = await adaEnters(ada, askId);

		expect(peersOf(socket.admitted).map((peer) => peer.kind)).toEqual(["person"]);
		socket.socket.close();
	});

	it("lists no agent whose last wait ended while the room was first seeded", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);

		const waited = await stub.fetch(`http://space/wait/${askId}/0`, {
			headers: { Upgrade: "websocket" },
		});

		const wait = waited.webSocket;

		if (wait === null) {
			throw new Error("No wait.");
		}

		wait.accept();
		const ticket = await run(ada.roomTicket(askId, "Ada", HZ));
		const hold = holdNextRoomOpen();
		const entering = enter(ticket);
		await hold.reached;
		const told = roomAgents.length;

		// The wait's end reaches the room while it is held, before it lists anyone.
		wait.close();

		await expect
			.poll(() => roomAgents.slice(told).some((each) => each.id === "agent:ada" && !each.waiting))
			.toBe(true);

		hold.release();
		const socket = await entering;

		expect(peersOf(socket.admitted).map((peer) => peer.kind)).toEqual(["person"]);
		socket.socket.close();
	});

	it("seeds the thread's diagrams, and lists the agent waiting on it, once a room whose first seeding failed is next joined", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);

		const waited = await stub.fetch(`http://space/wait/${askId}/0`, {
			headers: { Upgrade: "websocket" },
		});

		waited.webSocket?.accept();
		failNextRoomOpen();

		expect((await upgradeWith(await run(ada.roomTicket(askId, "Ada", HZ)))).status).not.toBe(101);
		expect(await heldIn(stub, askId)).toEqual([]);

		const socket = await adaEnters(ada, askId);

		expect(await heldIn(stub, askId)).toEqual([
			{ version: 1, block: 2, rev: 0, source: SOURCE_A },
			{ version: 1, block: 3, rev: 0, source: SOURCE_B },
		]);
		expect(
			peersOf(socket.admitted)
				.map((peer) => peer.kind)
				.toSorted(),
		).toEqual(["agent", "person"]);
		socket.socket.close();
		waited.webSocket?.close();
	});

	it("starts afresh, as someone is next admitted, a room left on the version before, as the call starting the new version's round failed", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const first = await adaEnters(ada, askId);
		const next = `${SOURCE_A}\n  b --> c`;
		failNextRoomCall("reset");

		await run(
			ada.update({
				askId,
				content: [{ type: "markdown", text: "Read this first." }, diagram(next)],
			}),
		);

		expect((await heldIn(stub, askId)).map((doc) => doc.version)).toEqual([1, 1]);
		const second = await adaEnters(ada, askId);

		expect(await heldIn(stub, askId)).toEqual([{ version: 2, block: 2, rev: 0, source: next }]);
		first.socket.close();
		second.socket.close();
	});

	it("starts the room afresh on the agent's next version, from its diagrams", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		edit(socket, 1, 2, 0);
		await socket.heard((frame) => frame.t === "edited");
		const next = `${SOURCE_A}\n  b --> c`;

		await run(
			ada.update({
				askId,
				content: [{ type: "markdown", text: "Read this first." }, diagram(next)],
			}),
		);

		expect(await socket.heard((frame) => frame.t === "source" && frame.at.version === 2)).toEqual({
			v: 1,
			t: "source",
			at: { version: 2, block: 2, rev: 0 },
			source: next,
		});
		socket.socket.close();
	});

	it("starts the room afresh on a plan's next round from the hook: the documents of the round before are gone", async () => {
		const { ada, stub } = fresh();
		const askId = (await run(ada.plan({ actor: ADA, input: planned("# Plan\n\n1. Do it.") }))).id;
		const socket = await adaEnters(ada, askId);

		// A plan shows no diagram, so its room holds no document of its own: one seeded into the round
		// it is in is what its next round clears.
		await runInDurableObject(stub, (_object, state) =>
			roomIn(state, askId).open([{ version: 1, block: 1, source: SOURCE_A }]),
		);
		expect(await heldIn(stub, askId)).toHaveLength(1);

		await run(ada.plan({ actor: ADA, input: planned("# Plan\n\n1. Do it, tested.") }));

		expect(await heldIn(stub, askId)).toEqual([]);
		socket.socket.close();
	});

	it("takes no edit to a version once its verdict is in", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		edit(socket, 1, 2, 0);
		await socket.heard((frame) => frame.t === "edited");

		await run(
			ada.reply(askId, { outcome: "changes_requested", version: 1, comment: "Tighten it." }, ADA),
		);

		edit(socket, 1, 2, 1);
		expect(await socket.heard((frame) => frame.t === "refused")).toMatchObject({
			at: { version: 1, block: 2, rev: 1 },
			reason: "stale",
		});
		socket.socket.close();
	});

	it("takes no edit to a version judged before its room opened", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		await run(
			ada.reply(askId, { outcome: "changes_requested", version: 1, comment: "Tighten it." }, ADA),
		);

		const socket = await adaEnters(ada, askId);
		edit(socket, 1, 2, 0);

		expect(await socket.heard((frame) => frame.t === "refused")).toMatchObject({
			at: { version: 1, block: 2, rev: 0 },
			reason: "stale",
		});
		socket.socket.close();
	});

	it("starts afresh a room the agent posts a new version to while a socket is admitted", async () => {
		const { ada } = fresh();
		const askId = await review(ada);
		const ticket = await run(ada.roomTicket(askId, "Ada", HZ));
		const hold = holdNextRoomOpen();
		const entering = enter(ticket);
		await hold.reached;
		const next = `${SOURCE_A}\n  b --> c`;

		await run(
			ada.update({
				askId,
				content: [{ type: "markdown", text: "Read this first." }, diagram(next)],
			}),
		);

		hold.release();
		const socket = await entering;
		hello(socket, 1, [2]);

		await socket.heard(
			(frame) => frame.t === "refused" && frame.at?.version === 1 && frame.reason === "stale",
		);

		hello(socket, 2, [2]);

		expect(
			await socket.heard((frame) => frame.t === "source" && frame.at.version === 2),
		).toMatchObject({ source: next });

		socket.socket.close();
	});

	it("finishes the room of a thread its agent closes while a socket is admitted", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		const at = Date.now() + DAY;
		// The alarm is due a day out, so the room is deleted only as the test runs it.
		holdWorkspace(space, at);

		try {
			const ticket = await run(ada.roomTicket(askId, "Ada", HZ));
			const hold = holdNextRoomOpen();
			const entering = upgradeWith(ticket);
			await hold.reached;
			const from = roomEnds.length;

			await run(ada.close(askId, "Not needed now."));
			hold.release();
			const response = await entering;

			// The close finished the room under the admission, which, catching up with the close, finds
			// it no longer live: it is refused, and calls the room no more.
			expect(response.webSocket).toBeNull();
			expect(roomEnds.slice(from)).toEqual(["finish"]);
			expect(await liveIn(stub, askId)).toBe(4);

			// The store's alarm deletes it.
			holdWorkspace(space, at + 1);
			await runDurableObjectAlarm(stub);
			expect(roomEnds.slice(from)).toEqual(["finish", "remove"]);
			expect(await liveIn(stub, askId)).toBe(0);
			expect(await heldIn(stub, askId)).toEqual([]);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("leaves a room owed its deletion when an admission finds it finished and deleted under it, so nothing a call of its made there outlives the thread", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		const at = Date.now() + DAY;
		// The alarm is due a day out, so the room is deleted only as the test runs it.
		holdWorkspace(space, at);

		try {
			const ticket = await run(ada.roomTicket(askId, "Ada", HZ));
			const hold = holdNextRoomOpen();
			const entering = upgradeWith(ticket);
			await hold.reached;

			// The thread closes, finishing the room, and the alarm deletes it, all under the admission,
			// whose call to the room the deletion ends.
			await run(ada.close(askId, "Not needed now."));
			holdWorkspace(space, at + 1);
			await runDurableObjectAlarm(stub);
			hold.release();
			const response = await entering;

			// The admission, catching up with the close, finds no live room: it is refused, and leaves
			// the room owed its deletion again, so whatever a call of its made of the room afresh, empty,
			// the alarm deletes.
			expect(response.webSocket).toBeNull();
			expect(await liveIn(stub, askId)).toBe(4);
			holdWorkspace(space, at + 2);
			await runDurableObjectAlarm(stub);
			expect(await liveIn(stub, askId)).toBe(0);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("counts no moves of a thread's room, nor of anyone's access to it, while no socket is being admitted to it", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		const group = await sharedWithBosGroup(space, ada, askId);
		const owner = await adaEnters(ada, askId);
		const bo = await enter(await boTicket(space, askId));
		const counts = () => runInDurableObject(stub, roomCountsIn);

		await run(
			ada.update({
				askId,
				content: [{ type: "markdown", text: "Read this first." }, diagram(SOURCE_B)],
			}),
		);
		await run(spaceClientFor(space, AS_ADA).setMembers(group, []));
		expect(await bo.closed).toBe(4001);
		expect.soft(await counts()).toBe(0);

		await run(ada.close(askId, "Not needed now."));
		expect(await owner.closed).toBe(1000);
		expect(await counts()).toBe(0);
	});

	it("finishes the room as the agent closes the thread: its sockets closed, it deleted, its flag cleared", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		expect(await liveIn(stub, askId)).toBe(1);

		await run(ada.close(askId, "Not needed now."));

		expect(await socket.closed).toBe(1000);
		await deleting(space, stub);
		expect(await liveIn(stub, askId)).toBe(0);
		expect(await heldIn(stub, askId)).toEqual([]);
		expect((await run(Effect.flip(ada.roomTicket(askId, "Ada", HZ))))._tag).toBe("AskClosed");
	});

	it("deletes a room it finished as a reply closed the thread only in a later call, the store's alarm, which makes no call to the room first: deleting a facet aborts a call still running on it", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		const from = roomEnds.length;

		await run(ada.reply(askId, { outcome: "approved", version: 1 }, ADA));

		expect(await socket.closed).toBe(1000);
		expect(roomEnds.slice(from)).toEqual(["finish"]);

		await deleting(space, stub);

		expect(roomEnds.slice(from)).toEqual(["finish", "remove"]);
		expect(await liveIn(stub, askId)).toBe(0);
		expect(await heldIn(stub, askId)).toEqual([]);
	});

	it("admits no one to a room finished as its store's erasure began, which stays owed its deletion and is called no more until the alarm deletes it", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		const at = Date.now() + DAY;
		// The alarm is due a day out, so the room is deleted only as the test runs it.
		holdWorkspace(space, at);

		try {
			await run(ada.finishRooms());
			expect(await socket.closed).toBe(1000);
			expect(await liveIn(stub, askId)).toBe(4);
			const from = roomEnds.length;

			const response = await upgradeWith(await run(ada.roomTicket(askId, "Ada", HZ)));

			expect(response.webSocket).toBeNull();
			expect(await liveIn(stub, askId)).toBe(4);

			holdWorkspace(space, at + 1);
			await runDurableObjectAlarm(stub);
			expect(roomEnds.slice(from)).toEqual(["remove"]);
			expect(await liveIn(stub, askId)).toBe(0);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("makes no call to a room it finished while the room waits to be deleted, as the agent's wait on the thread closes", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);

		const waited = await stub.fetch(`http://space/wait/${askId}/0`, {
			headers: { Upgrade: "websocket" },
		});

		const wait = waited.webSocket;

		if (wait === null) {
			throw new Error("No wait.");
		}

		wait.accept();
		const socket = await adaEnters(ada, askId);
		const from = roomEnds.length;

		await run(ada.reply(askId, { outcome: "approved", version: 1 }, ADA));

		expect(await socket.closed).toBe(1000);
		const told = roomAgents.length;
		wait.close();

		await expect
			.poll(() => runInDurableObject(stub, (_instance, state) => state.getWebSockets().length))
			.toBe(0);

		await deleting(space, stub);

		expect(roomAgents.slice(told)).toEqual([]);
		expect(roomEnds.slice(from)).toEqual(["finish", "remove"]);
	});

	it("deletes no room in the alarm run whose gone job finished it, though the rooms job was due in that run for another room", async () => {
		const { space, ada, stub } = fresh();
		const start = Date.now() + DAY;
		holdWorkspace(space, start);

		try {
			const gone = await review(ada);
			const goneSocket = await adaEnters(ada, gone);
			await run(
				ada.reply(gone, { outcome: "changes_requested", version: 1, comment: "Tighten it." }, ADA),
			);

			// Another thread's room couldn't finish as it closed, so the rooms job is due.
			const other = await review(ada, { ...REVIEWING, title: "The other" });
			await adaEnters(ada, other);
			failNextRoomCall("finish");
			await run(ada.close(other, "Not needed now."));
			const from = roomEnds.length;

			holdWorkspace(space, start + 2 * 60 * 60_000);
			await runDurableObjectAlarm(stub);

			expect(await closedWithin(goneSocket.closed)).toBe(1000);
			expect(roomEnds.slice(from)).toEqual(["finish", "finish"]);

			holdWorkspace(space, start + 2 * 60 * 60_000 + 1);
			await runDurableObjectAlarm(stub);

			expect(roomEnds.slice(from)).toEqual(["finish", "finish", "remove", "remove"]);
			expect([await liveIn(stub, gone), await liveIn(stub, other)]).toEqual([0, 0]);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("finishes the room once the store's alarm has run, when finishing it failed as the thread closed, and deletes it on the alarm's next run", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		failNextRoomCall("finish");
		const from = roomEnds.length;

		await run(ada.close(askId, "Not needed now."));

		expect.soft(await liveIn(stub, askId)).not.toBe(0);
		await runDurableObjectAlarm(stub);
		expect(await closedWithin(socket.closed)).toBe(1000);
		expect(roomEnds.slice(from)).toEqual(["finish"]);
		await deleting(space, stub);
		expect(roomEnds.slice(from)).toEqual(["finish", "remove"]);
		expect(await liveIn(stub, askId)).toBe(0);
		expect(await heldIn(stub, askId)).toEqual([]);
	});

	it("finishes the room as a reply closes the thread", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);

		await run(ada.reply(askId, { outcome: "approved", version: 1 }, ADA));

		expect(await socket.closed).toBe(1000);
		await deleting(space, stub);
		expect(await liveIn(stub, askId)).toBe(0);
		expect(await heldIn(stub, askId)).toEqual([]);
	});

	it("finishes the room as the store's gone job closes a thread whose agent went", async () => {
		const { space, ada, stub } = fresh();
		const start = Date.now() + DAY;
		holdWorkspace(space, start);

		try {
			const askId = await review(ada);
			const socket = await adaEnters(ada, askId);
			await run(
				ada.reply(askId, { outcome: "changes_requested", version: 1, comment: "Tighten it." }, ADA),
			);

			holdWorkspace(space, start + 2 * 60 * 60_000);
			await runDurableObjectAlarm(stub);

			expect((await run(ada.get(askId))).status).toBe("closed");
			expect(await closedWithin(socket.closed)).toBe(1000);
			holdWorkspace(space, start + 2 * 60 * 60_000 + 1);
			await runDurableObjectAlarm(stub);
			expect(await liveIn(stub, askId)).toBe(0);
			expect(await heldIn(stub, askId)).toEqual([]);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("finishes the room as the end of the agent's turn in the terminal closes its permission prompt", async () => {
		const { space, ada, stub } = fresh();
		const askId = (await run(ada.permission({ actor: ADA, input: PROMPT }))).id;
		const socket = await adaEnters(ada, askId);

		await run(ada.terminal({ actor: ADA, input: TURN_ENDED }));

		expect((await run(ada.get(askId))).status).toBe("closed");
		expect(await closedWithin(socket.closed)).toBe(1000);
		await deleting(space, stub);
		expect(await liveIn(stub, askId)).toBe(0);
		expect(await heldIn(stub, askId)).toEqual([]);
	});

	it("closes a socket the room accepted on an earlier build with 1012 on its next frame, so it reconnects onto this code", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		const earlier = new Date(Date.parse(buildOf(env) ?? "") - 60_000).toISOString();

		await runInDurableObject(stub, (_object, state) => roomIn(state, askId).backdate(earlier));
		socket.socket.send(
			JSON.stringify({ v: 1, t: "pointer", at: { version: 1, block: 2, rev: 0 }, x: 1, y: 1 }),
		);

		expect(await socket.closed).toBe(RECONNECT_ONTO_NEW_CODE);
	});

	it("leaves no room once the store is erased, finishing it in one call and deleting it only in the erasure's next, which makes no call to the room first", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		const from = roomEnds.length;

		await run(ada.finishRooms());

		expect(roomEnds.slice(from)).toEqual(["finish"]);
		expect(await socket.closed).toBe(1000);

		await stub.erase();

		expect(roomEnds.slice(from)).toEqual(["finish", "remove"]);
		expect(await heldIn(stub, askId)).toEqual([]);
	});

	it("finishes no room for a removal from before its person came back, and does for the next", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		const from = roomEnds.length;
		// As a store that registered once its person was back from the removal numbered 1.
		await runInDurableObject(stub, (_object, { storage }) => {
			storage.sql.exec("UPDATE identity SET removal = 1");
		});

		await run(ada.finishRooms(1));

		expect(roomEnds.slice(from)).toEqual([]);
		expect(socket.socket.readyState).toBe(WebSocket.READY_STATE_OPEN);

		await run(ada.finishRooms(2));

		expect(roomEnds.slice(from)).toEqual(["finish"]);
		expect(await socket.closed).toBe(1000);
	});

	it("ends a room it can't finish as the store is erased, deleting it: its documents gone and its socket closed", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		expect(await heldIn(stub, askId)).toHaveLength(2);
		failNextRoomCall("finish");

		await erasing(ada, stub);

		expect(await closedWithin(socket.closed)).not.toBe("open");
		expect(await heldIn(stub, askId)).toEqual([]);
	});

	it("fails the store's erase while a room it can't finish can't be deleted either, and ends the room as the erase is tried again", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		failNextRoomCall("finish", "remove");

		const erased = await erasing(ada, stub).then(
			() => "erased",
			() => "refused",
		);

		expect.soft(erased).toBe("refused");
		await erasing(ada, stub);

		expect(await closedWithin(socket.closed)).toBe(1000);
		expect(await heldIn(stub, askId)).toEqual([]);
		expect(await asksIn(stub)).toBe(0);
	});

	it("fails the store's erase while it can't read which rooms are live, and erases it, its rooms with it, once it can", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);
		const socket = await adaEnters(ada, askId);
		const restore = failRoomBookkeeping();

		const erased = await erasing(ada, stub).then(
			() => "erased",
			() => "refused",
		);

		restore();
		expect.soft(erased).toBe("refused");
		expect(await asksIn(stub)).toBe(1);
		await erasing(ada, stub);

		expect(await asksIn(stub)).toBe(0);
		expect(await closedWithin(socket.closed)).toBe(1000);
		expect(await heldIn(stub, askId)).toEqual([]);
	});

	it("logs the store that couldn't end its rooms as it was erased, and that the erasure will run again", async () => {
		const { ada, stub } = fresh();
		await review(ada);
		const failed = vi.spyOn(console, "error");
		const restore = failRoomBookkeeping();

		try {
			await stub.erase().catch(() => "refused");
		} finally {
			restore();
		}

		const lines = failed.mock.calls
			.map(([line]) => {
				const written: UnfinishedLine | undefined = line;

				return written;
			})
			.filter((line) => line?.event === EVENTS.roomsUnfinished);

		failed.mockRestore();
		expect(lines).toHaveLength(1);
		expect(lines[0]?.["loopback.store.ref"]).toBe(
			personRef(await runInDurableObject(stub, (_i, state) => state.id.toString())),
		);
		expect(lines[0]?.["loopback.erasure.retries"]).toBe(true);
		await stub.erase();
	});

	it("deletes the finished rooms before the store stops taking calls, and there only the one it couldn't", async () => {
		const { ada, stub } = fresh();

		for (const title of ["First", "Second", "Third"]) {
			// oxlint-disable-next-line no-await-in-loop -- one room after another
			await adaEnters(ada, await review(ada, { ...REVIEWING, title }));
		}

		await run(ada.finishRooms());
		const from = roomEnds.length;
		let before: number | undefined;

		await runInDurableObject(stub, (_object, state) => {
			const holding = state.blockConcurrencyWhile.bind(state);

			Object.assign(state, {
				blockConcurrencyWhile: <T>(erase: () => Promise<T>) => {
					before = roomEnds.length - from;

					return holding(erase);
				},
			});
		});

		failNextRoomCall("remove");
		await stub.erase();

		// The failed one isn't counted, as its deletion never ran: two before, and that one then.
		expect(before).toBe(2);
		expect(roomEnds.slice(from)).toEqual(["remove", "remove", "remove"]);
	});

	it("lets the store's other calls run while it deletes many finished rooms", async () => {
		const { ada, stub } = fresh();

		for (let nth = 0; nth < 100; nth += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one room after another
			await adaEnters(ada, await review(ada, { ...REVIEWING, title: `Review ${nth}` }));
		}

		await run(ada.finishRooms());
		const from = roomEnds.length;
		const erased = stub.erase();
		let answeredAfter: number | undefined;

		const read = run(ada.page("open", null, 1, "ada")).then(() => {
			answeredAfter = roomEnds.length - from;
		});

		await Promise.all([erased, read]);

		expect(roomEnds.length - from).toBe(100);
		expect(answeredAfter).toBeLessThan(100);
	}, 120_000);

	describe.each<[string, "finish" | "remove", () => void]>([
		["while it finishes its rooms", "finish", () => undefined],
		["while it deletes them, still taking calls", "remove", () => undefined],
		[
			"while it deletes them and takes none",
			"remove",
			() => failNextRoomCall("remove", "remove", "remove"),
		],
	])("an erasure whose store is reset at its second room, %s", (_, end, prepare) => {
		/** A store with three rooms, somebody in each, and what's left of them. */
		const withRooms = async () => {
			const { space, ada, stub } = fresh();
			const rooms: Array<{ readonly askId: string; readonly socket: Entered }> = [];

			for (const title of ["First", "Second", "Third"]) {
				// oxlint-disable-next-line no-await-in-loop -- one room after another
				const askId = await review(ada, { ...REVIEWING, title });
				// oxlint-disable-next-line no-await-in-loop -- as above
				rooms.push({ askId, socket: await adaEnters(ada, askId) });
			}

			const from = roomEnds.length;

			return {
				space,
				stub,
				ended: () => roomEnds.slice(from).filter((one) => one === end).length,
				left: async () => ({
					asks: await asksIn(stub),
					documents: (await Promise.all(rooms.map(({ askId }) => heldIn(stub, askId)))).flat(),
					open: (await Promise.all(rooms.map(({ socket }) => closedWithin(socket.closed)))).filter(
						(code) => code === "open",
					),
				}),
			};
		};

		// A finish is written before the next begins. Deletions are written a few dozen at a time, so the
		// last ones may be done again, which finds nothing to delete.
		const atMost = end === "finish" ? 3 : 4;

		it("carries on by itself, and leaves nothing", async () => {
			const { space, ended, left } = await withRooms();
			prepare();
			// Once by itself, as a busy machine may try again before a test lets go.
			const cut = cutStoreAt(end, 1, 1);

			await core().erase(space);

			expect(cut.release()).toBe(1);

			expect(ended()).toBeGreaterThanOrEqual(3);
			expect(ended()).toBeLessThanOrEqual(atMost);
			expect(await left()).toEqual({ asks: 0, documents: [], open: [] });
		});

		it("isn't said to be done while it goes on being reset, and the next one carries it on", async () => {
			const { space, stub, ended, left } = await withRooms();
			prepare();
			const cut = cutStoreAt(end, 1);

			const first = await core()
				.erase(space)
				.then(
					() => "erased",
					() => "refused",
				);

			expect(cut.release()).toBeGreaterThan(1);
			expect(first).toBe("refused");
			expect(ended()).toBe(1);
			expect(await asksIn(stub)).toBe(3);

			await core().erase(space);

			expect(ended()).toBeGreaterThanOrEqual(3);
			expect(ended()).toBeLessThanOrEqual(atMost);
			expect(await left()).toEqual({ asks: 0, documents: [], open: [] });
		});
	});

	it("has most of many rooms' deletions behind it once its store is reset, and doesn't begin with the first again", async () => {
		const { space, ada, stub } = fresh();
		const many = 200;

		for (let nth = 0; nth < many; nth += 1) {
			// oxlint-disable-next-line no-await-in-loop -- one room after another
			await adaEnters(ada, await review(ada, { ...REVIEWING, title: `Review ${nth}` }));
		}

		const from = roomEnds.length;
		const removed = () => roomEnds.slice(from).filter((one) => one === "remove").length;
		const cut = cutStoreAt("remove", many - 10);

		await expect(core().erase(space)).rejects.toThrow();

		cut.release();
		expect(removed()).toBe(many - 10);

		await core().erase(space);

		expect(await asksIn(stub)).toBe(0);
		expect(removed()).toBeLessThan(many + many / 2);
	}, 120_000);

	it("ends every room it can as the store is erased, though one can't be deleted, and that one as the erase is tried again", async () => {
		const { ada, stub } = fresh();
		const firstId = await review(ada);
		const first = await adaEnters(ada, firstId);
		const secondId = await review(ada, { ...REVIEWING, title: "The other" });
		const second = await adaEnters(ada, secondId);
		// Each once before the store stops taking calls, and one of them again as it is erased.
		failNextRoomCall("remove", "remove", "remove");

		const erased = await erasing(ada, stub).then(
			() => "erased",
			() => "refused",
		);

		const held = async () =>
			[(await heldIn(stub, firstId)).length, (await heldIn(stub, secondId)).length].toSorted(
				(x, y) => x - y,
			);

		expect.soft(erased).toBe("refused");
		expect(await held()).toEqual([0, 2]);
		await erasing(ada, stub);

		expect(await held()).toEqual([0, 0]);
		expect([await closedWithin(first.closed), await closedWithin(second.closed)]).toEqual([
			1000, 1000,
		]);
	});
});

/** The moment the tests of a room socket's end hold their workspaces at: a whole minute, a day from now. */
const START = Math.ceil(Date.now() / 60_000) * 60_000 + DAY;

/** The start of 2189, the last moment a store's alarm is set for. */
const LAST_ALARM = Date.UTC(2189, 0, 1);

/** A socket's end past it: 2286, as a token whose `exp` is `9999999999` lasts until. */
const FAR_END = 9_999_999_999_000;

/** When a store's alarm is set for, if it is. */
const alarmOf = (stub: DurableObjectStub) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

describe("a thread's room socket that ends", () => {
	it("is heard no more from its end, and told nothing, its edits among them, and the others go on", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		const ends = Date.now() + 60 * 60_000;
		// Ada on two devices, as only she may edit: the first's pass ends, the other's doesn't.
		const ending = await enter(await run(ada.roomTicket(askId, "Ada", HZ, ends)));
		const owner = await adaEnters(ada, askId);
		holdRoomSocket(ending.admitted.client, ends - 1);
		edit(ending, 1, 2, 0);
		await owner.heard((frame) => frame.t === "edited" && frame.at.rev === 1);
		await ending.heard((frame) => frame.t === "edited" && frame.at.rev === 1);

		holdRoomSocket(ending.admitted.client, ends);
		const heard = ending.frames.length;
		edit(ending, 1, 2, 1);
		expect(await closedWithin(ending.closed)).toBe(4002);
		edit(owner, 1, 3, 0);
		await settled(owner);
		expect(ending.frames).toHaveLength(heard);

		const revs = (await heldIn(personStub(space, "ada"), askId)).map(({ block, rev }) => ({
			block,
			rev,
		}));

		expect(revs).toEqual([
			{ block: 2, rev: 1 },
			{ block: 3, rev: 1 },
		]);
		releaseRoomSocket(ending.admitted.client);
		owner.socket.close();
	});

	it("is closed by the store's alarm where nobody says anything, the others are told who has gone, and the alarm is set for the next to end", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		await shareWithBo(space, ada, askId, false);
		const ends = START + 58_000;

		const boTicketed = await run(
			spaceClientFor(space, { id: "bo", groups: [] }).roomTicketTheirs(
				"ada",
				askId,
				"Bo",
				HZ,
				ends,
			),
		);

		const bo = await enter(boTicketed);
		const owner = await enter(await run(ada.roomTicket(askId, "Ada", HZ, START + 120_000)));
		await evictDurableObject(stub);

		// Each room socket reads the clock held for it, and its store the workspace's.
		holdRoomSocket(bo.admitted.client, START + 60_000);
		holdRoomSocket(owner.admitted.client, START + 60_000);
		holdWorkspace(space, START + 60_000);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await closedWithin(bo.closed)).toBe(4002);
		const left = await owner.heard((frame) => frame.t === "peers" && frame.peers.length === 1);
		expect(peersOf(left).map(({ id }) => id)).toEqual(["ada"]);

		holdRoomSocket(owner.admitted.client, START + 120_000);
		holdWorkspace(space, START + 120_000);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await closedWithin(owner.closed)).toBe(4002);
		releaseRoomSocket(bo.admitted.client);
		releaseRoomSocket(owner.admitted.client);
		releaseWorkspace(space);
	}, 20_000);

	it("is closed by the store's alarm though the store slept and a call woke it", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		holdWorkspace(space, START);
		const owner = await enter(await run(ada.roomTicket(askId, "Ada", HZ, START + 60_000)));
		await evictDurableObject(stub);

		await run(ada.roomTicket(askId, "Ada", HZ));
		holdRoomSocket(owner.admitted.client, START + 60_000);
		holdWorkspace(space, START + 60_000);

		try {
			await runDurableObjectAlarm(stub);
			expect(await closedWithin(owner.closed)).toBe(4002);
		} finally {
			releaseRoomSocket(owner.admitted.client);
			releaseWorkspace(space);
		}
	});

	it("is closed by the store's alarm though it was admitted as the alarm closed another", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		holdWorkspace(space, START);
		const first = await enter(await run(ada.roomTicket(askId, "Ada", HZ, START + 10_000)));
		const ticket = await run(ada.roomTicket(askId, "Ada", HZ, START + 40_000));
		holdRoomSocket(first.admitted.client, START + 10_000);
		holdWorkspace(space, START + 10_000);
		const hold = holdNextRoomEnds();
		const ran = runDurableObjectAlarm(stub);
		await hold.reached;
		const second = await enter(ticket);
		hold.release();
		await ran;

		holdRoomSocket(second.admitted.client, START + 40_000);
		holdWorkspace(space, START + 40_000);

		try {
			await runDurableObjectAlarm(stub);
			expect(await closedWithin(first.closed)).toBe(4002);
			expect(await closedWithin(second.closed)).toBe(4002);
		} finally {
			releaseRoomSocket(first.admitted.client);
			releaseRoomSocket(second.admitted.client);
			releaseWorkspace(space);
		}
	});

	it("is closed by the alarm's next run where its room couldn't, and the store keeps no end after it", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		holdWorkspace(space, START);
		const owner = await enter(await run(ada.roomTicket(askId, "Ada", HZ, START + 10_000)));
		holdRoomSocket(owner.admitted.client, START + 20_000);
		holdWorkspace(space, START + 10_000);

		const ends = () =>
			runInDurableObject(stub, (_object, state) =>
				state.storage.sql
					.exec<{ at: number }>("SELECT at FROM room_ends")
					.toArray()
					.map(({ at }) => at),
			);

		try {
			failNextRoomCall("closeEnded");
			await runDurableObjectAlarm(stub);
			expect(await ends()).toEqual([START + 20_000]);
			expect(await closedWithin(owner.closed, 100)).toBe("open");

			holdWorkspace(space, START + 20_000);
			await runDurableObjectAlarm(stub);
			expect(await closedWithin(owner.closed)).toBe(4002);
			expect(await ends()).toEqual([]);
		} finally {
			releaseRoomSocket(owner.admitted.client);
			releaseWorkspace(space);
		}
	});

	it("isn't opened where it has ended by the time its room is ready", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		holdWorkspace(space, START);

		try {
			const ticket = await run(ada.roomTicket(askId, "Ada", HZ, START + 10_000));
			const hold = holdNextRoomOpen();
			const entering = upgradeWith(ticket);
			await hold.reached;
			holdWorkspace(space, START + 10_000);
			hold.release();
			expect((await entering).status).toBe(401);
		} finally {
			releaseWorkspace(space);
		}
	});

	it("is let in for a credential that lasts past the last moment an alarm takes, and its store answers every call after", async () => {
		const { space, ada, stub } = fresh();
		const askId = await review(ada);
		holdWorkspace(space, START);
		const near = await enter(await run(ada.roomTicket(askId, "Ada", HZ, START + 10_000)));
		const far = await enter(await run(ada.roomTicket(askId, "Ada", HZ, FAR_END)));
		holdRoomSocket(near.admitted.client, START + 10_000);
		holdWorkspace(space, START + 10_000);

		try {
			expect(await runDurableObjectAlarm(stub)).toBe(true);
			expect(await closedWithin(near.closed)).toBe(4002);
			expect(await alarmOf(stub)).toBe(LAST_ALARM);

			await evictDurableObject(stub);
			await run(ada.roomTicket(askId, "Ada", HZ, null));
			expect(await closedWithin(far.closed, 100)).toBe("open");
		} finally {
			releaseRoomSocket(near.admitted.client);
			releaseWorkspace(space);
			far.socket.close();
		}
	});

	it("answers again by itself where its store kept a socket's end past the last moment an alarm takes", async () => {
		const { ada, stub } = fresh();
		const askId = await review(ada);

		await runInDurableObject(stub, (_object, state) => {
			state.storage.sql.exec("INSERT INTO room_ends (at, ask_id) VALUES (?, ?)", FAR_END, askId);
		});
		await evictDurableObject(stub);

		await run(ada.roomTicket(askId, "Ada", HZ, null));
		expect(await alarmOf(stub)).toBeLessThanOrEqual(LAST_ALARM);
	});

	it("isn't opened once it would have ended", async () => {
		const { space, ada } = fresh();
		const askId = await review(ada);
		holdWorkspace(space, START);
		const ticket = await run(ada.roomTicket(askId, "Ada", HZ, START + 10_000));
		holdWorkspace(space, START + 10_000);
		expect((await upgradeWith(ticket)).status).toBe(401);
		releaseWorkspace(space);
	});
});
