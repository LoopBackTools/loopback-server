import type { Feed, QuestionInput, ServerEvent } from "@loopbacktools/contract";
import { REVISION } from "@loopbacktools/contract/schema";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Caller } from "../../src/rpc.ts";
import { buildOf } from "../../src/core/space/rpc.ts";
import { core } from "./binding.ts";
import { callerFor } from "./caller.ts";
import { insertOldAsk, personClientFor, personStub } from "./stores.ts";

/**
 * An inbox follows two feeds, its person's store and the workspace's, each on a socket that keeps
 * who it is, and a change reaches only the sockets that may see it. Every socket here is opened as
 * an edge opens one: with a ticket, through the core's entry point.
 */

/** A question whose text is `question`, so each ask is told apart. */
const colour = (question: string): QuestionInput => ({
	questions: [{ question, options: [{ label: "Red" }, { label: "Blue" }] }],
	project: "sockets",
});

/** The frames an inbox socket has heard, how it closed, and a wait for the next of them. */
const listen = (socket: WebSocket) => {
	const frames: ServerEvent[] = [];
	const listeners = new Set<() => void>();
	const closed = new Promise<number>((resolve) => {
		socket.addEventListener("close", (event) => resolve(event.code));
	});
	socket.addEventListener("message", (event) => {
		frames.push(JSON.parse(String(event.data)) as ServerEvent);
		for (const listener of listeners) listener();
	});
	socket.accept();
	/** The frames once `count` have come, or those that came within a second. */
	const until = (count: number) =>
		new Promise<ServerEvent[]>((resolve) => {
			const check = () => {
				if (frames.length < count) return;
				listeners.delete(check);
				resolve(frames.slice());
			};
			listeners.add(check);
			setTimeout(() => {
				listeners.delete(check);
				resolve(frames.slice());
			}, 1_000);
			check();
		});
	return { socket, frames, closed, until };
};

/** An inbox's socket upgrade through the core, at the store with `ref`, offering `secret`. */
const upgradeAt = (ref: string, secret: string) =>
	core().fetch(
		new Request(`http://core/spaces/id/${ref}/events?ticket=${encodeURIComponent(secret)}`, {
			headers: { Upgrade: "websocket" },
		}),
	);

/** A ticket's two parts, `<ref>.<secret>`. */
const partsOf = (ticket: string) => {
	const [ref = "", secret = ""] = ticket.split(".");
	return { ref, secret };
};

/** A ticket onto one of the caller's feeds, as the edge asks the core for one. */
const ticketFor = async (caller: Caller, feed: Feed) => {
	const issued = await core().EventTickets_issue(caller, { feed });
	expect(issued.status).toBe(201);
	return partsOf(issued.body.ticket);
};

/** An inbox socket opened with `ticket`, listened to. */
const open = async ({ ref, secret }: { ref: string; secret: string }) => {
	const response = await upgradeAt(ref, secret);
	expect(response.status).toBe(101);
	if (response.webSocket === null) throw new Error("No socket.");
	return listen(response.webSocket);
};

/** The caller's inbox socket on one of their feeds. */
const follow = async (caller: Caller, feed: Feed) => open(await ticketFor(caller, feed));

/**
 * An ask the caller's agent opens, as a task, so it doesn't wait. Each is a question of its own: the
 * same question asked again rejoins the first.
 */
const ask = async (caller: Caller) => {
	const opened = await core().askQuestion(caller, colour(crypto.randomUUID()));
	if (opened.outcome !== "started") throw new Error(`Not opened: ${opened.outcome}.`);
	return opened.askId;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

const idsIn = (frame: ServerEvent | undefined) =>
	frame?.type === "snapshot" ? frame.snapshot.open.map((each) => each.id) : undefined;

describe("an inbox's socket", () => {
	it("keeps who an inbox socket is through hibernation", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const askId = await ask(ada);
		const inbox = await follow(ada, "own");
		await inbox.until(1);
		await evictDurableObject(personStub(space, "ada"));
		const replied = await core().Asks_reply(ada, {
			id: askId,
			owner: "ada",
			reply: { outcome: "answered", version: 1, answers: [{ question: "1", selected: ["Red"] }] },
		});
		expect(replied.status).toBe(200);
		const [, heard] = await inbox.until(2);
		expect(heard).toMatchObject({ type: "ask.updated", ask: { id: askId, status: "closed" } });
		inbox.socket.close();
	});

	it("tells each person only of their own asks on their own feed", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const before = await ask(ada);
		const adas = await follow(ada, "own");
		const bos = await follow(bo, "own");
		// Bo on Ada's store, with a ticket her store issued him, as no entry point issues one.
		const issued = await Effect.runPromise(personClientFor(space, "ada").issueTicket("bo"));
		const onHers = await open({ ref: issued.spaceId, secret: issued.secret });
		const [adasFirst] = await adas.until(1);
		const [onHersFirst] = await onHers.until(1);
		expect(idsIn(adasFirst)).toEqual([before]);
		expect(idsIn(onHersFirst)).toEqual([]);

		const askId = await ask(ada);
		const [, heard] = await adas.until(2);
		expect(heard).toMatchObject({ type: "ask.opened", ask: { id: askId, owner: "ada" } });
		await settle();
		expect(bos.frames).toHaveLength(1);
		expect(onHers.frames).toHaveLength(1);
		for (const each of [adas, bos, onHers]) each.socket.close();
	});

	it("tells everyone in the workspace of a change to an old ask", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const bo = callerFor("bo", space);
		const old = await insertOldAsk(space, { question: "Keep the old cache?" });
		const adas = await follow(ada, "workspace");
		const bos = await follow(bo, "workspace");
		await Promise.all([adas.until(1), bos.until(1)]);
		const replied = await core().Asks_reply(bo, { id: old, reply: { outcome: "dismissed" } });
		expect(replied.status).toBe(200);
		for (const each of [adas, bos]) {
			const [, heard] = await each.until(2);
			expect(heard).toMatchObject({ type: "ask.updated", ask: { id: old, status: "closed" } });
			each.socket.close();
		}
	});

	it("refuses a ticket at a store that didn't issue it", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const { ref, secret } = await ticketFor(ada, "own");
		const workspaceRef = exports.Space.idFromName(space).toString();
		expect(ref).not.toBe(workspaceRef);
		const refused = await upgradeAt(workspaceRef, secret);
		expect(refused.status).toBe(401);
		expect(await refused.json()).toMatchObject({ code: "auth.unauthorized" });
		// Refused there, it is still unspent where it was issued.
		const inbox = await open({ ref, secret });
		await inbox.until(1);
		inbox.socket.close();
		expect((await upgradeAt(ref, secret)).status).toBe(401);
	});

	it("issues an edge from before feeds a ticket for its caller's own feed", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const hers = await ask(ada);
		// What an edge at revision 3 sends: no feed.
		const issued = await core().EventTickets_issue(ada, {} as never);
		expect(issued.status).toBe(201);
		const inbox = await open(partsOf(issued.body.ticket));
		const [first] = await inbox.until(1);
		expect(idsIn(first)).toEqual([hers]);
		inbox.socket.close();
	});

	it("starts each feed from its store's page", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const old = await insertOldAsk(space, { question: "From before?" });
		const hers = await ask(ada);
		const own = await follow(ada, "own");
		const workspace = await follow(ada, "workspace");
		const [ownFirst] = await own.until(1);
		const [workspaceFirst] = await workspace.until(1);
		expect(idsIn(ownFirst)).toEqual([hers]);
		expect(idsIn(workspaceFirst)).toEqual([old]);
		own.socket.close();
		workspace.socket.close();
	});

	it("closes a socket other code accepted, once a wake finds it, so it reconnects", async () => {
		const space = crypto.randomUUID();
		const ada = callerFor("ada", space);
		const inbox = await follow(ada, "own");
		await inbox.until(1);
		// As code from before sockets kept who they are left it, then hibernated.
		const earlier = new Date(Date.parse(buildOf(env) ?? "") - 60_000).toISOString();
		await runInDurableObject(personStub(space, "ada"), (_object, state) => {
			for (const socket of state.getWebSockets()) {
				socket.serializeAttachment({ kind: "inbox", revision: REVISION, build: earlier });
			}
		});
		await evictDurableObject(personStub(space, "ada"));
		await ask(ada);
		expect(await inbox.closed).toBe(1012);
		expect(inbox.frames).toHaveLength(1);
	});
});
